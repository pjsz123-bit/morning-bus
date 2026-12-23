'use strict';
// 휴대폰에서 열기의 잠금. 서버를 켤 때 접속 번호(숫자 8자리)를 무작위로 만들고, 번호를 맞힌 브라우저에 쿠키를 준다.
// 번호와 쿠키 값은 메모리에만 둔다. 파일, 기록, 화면으로 보내는 답에 적지 않는다. 서버를 끄면 모두 사라진다.

const crypto = require('node:crypto');

const DIGITS = 8;
const MAX_FAILS = 5; // 이만큼 틀리면
const LOCK_MS = 10 * 60 * 1000; // 10분 동안 번호 입력을 모두 거절한다
const COOKIE = '__Host-gil-session'; // __Host- : Secure 이고 이 주소에서만 쓰이는 쿠키만 받는다는 브라우저 규칙
const COOKIE_MAX_AGE_S = 30 * 24 * 3600; // 브라우저를 닫아도 남게 한다. 서버를 다시 켜면 어차피 못 쓴다

// 길이가 달라도 걸리는 시간이 같도록, 둘 다 해시한 뒤 timingSafeEqual 로 견준다.
function sameText(a, b) {
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

// deps.now: 지금 시각(ms). 시험에서 시간을 바꾸는 용도.
function create(deps = {}) {
  const now = deps.now || Date.now;
  const code = String(crypto.randomInt(0, 10 ** DIGITS)).padStart(DIGITS, '0');
  const sessions = new Set(); // 번호를 통과한 쿠키 값들 (접속 번호와 상관없는 무작위 값)
  let fails = 0;
  let lockedUntil = 0;

  // 번호를 넣어 본다. 돌려주는 것: { ok: true, token } | { ok: false, locked, left, waitMin }
  function enter(input) {
    const waitMs = lockedUntil - now();
    if (waitMs > 0) return { ok: false, locked: true, left: 0, waitMin: Math.ceil(waitMs / 60000) };
    const text = typeof input === 'string' ? input.trim() : '';
    if (sameText(text, code)) {
      fails = 0;
      const token = crypto.randomBytes(32).toString('hex');
      sessions.add(token);
      return { ok: true, token };
    }
    fails += 1;
    if (fails >= MAX_FAILS) {
      fails = 0;
      lockedUntil = now() + LOCK_MS;
      return { ok: false, locked: true, left: 0, waitMin: Math.ceil(LOCK_MS / 60000) };
    }
    return { ok: false, locked: false, left: MAX_FAILS - fails, waitMin: 0 };
  }

  // 요청의 Cookie 머리글에 통과한 쿠키가 있는지.
  function passed(cookieHeader) {
    for (const part of String(cookieHeader || '').split(';')) {
      const at = part.indexOf('=');
      if (at > 0 && part.slice(0, at).trim() === COOKIE && sessions.has(part.slice(at + 1).trim())) return true;
    }
    return false;
  }

  const setCookie = (token) => `${COOKIE}=${token}; Path=/; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; Secure; SameSite=Lax`;

  return { code, enter, passed, setCookie };
}

module.exports = { DIGITS, MAX_FAILS, LOCK_MS, COOKIE, create };
