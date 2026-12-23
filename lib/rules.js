'use strict';
// 거절에서 배우기: 거절한 이유를 세고, 같은 이유가 쌓이면 어떤 규칙을 물어볼지 정한다.
//   - 이유는 버튼으로 고른 코드만 받는다(글은 받지 않는다).
//   - 이유와 규칙의 짝은 여기(RULE_OF)에 정해 둔다. AI는 묻는 문장만 쓰고, 어떤 규칙인지는 코드가 정한다.
//   - 규칙은 사람이 승인해야 생긴다(lib/approval.js 를 거친다). 여기서는 저장만 한다.
//   - 규칙으로 길을 거르는 일은 lib/criteria.js 한 곳에서 한다.
// 실시간의 규칙은 data/private/my-rules.json 에, 재생의 규칙은 메모리에만 둔다.

const fs = require('node:fs');
const path = require('node:path');
const criteria = require('./criteria');

const FILE = path.join(__dirname, '..', 'data', 'private', 'my-rules.json');
const NUM = {
  windowDays: 7, // 이 기간 안에
  needed: 2, // 같은 이유로 이만큼 거절하면 규칙을 물어본다
  quietDays: 7, // 규칙 제안을 거절하면 이 기간 동안 같은 규칙을 다시 묻지 않는다
};
const DAY_MS = 24 * 3600 * 1000;

// 거절 이유 버튼 (순서대로 보여 준다)
const REASONS = [
  { code: 'transfers', label: '환승이 늘어서' },
  { code: 'walk', label: '더 걸어야 해서' },
  { code: 'fare', label: '더 비싸서' },
  { code: 'familiar', label: '지금 길이 익숙해서' },
  { code: 'none', label: '그냥' },
];
// 이유 → 규칙. "그냥"은 규칙이 없다.
const RULE_OF = { transfers: 'noMoreTransfers', walk: 'noMoreWalk', fare: 'noPricier', familiar: 'minGain', none: null };

const isReason = (code) => typeof code === 'string' && REASONS.some((r) => r.code === code);
const empty = () => ({ rules: [], rejections: [], declined: [] });

// 저장된 것을 읽어 모양을 맞춘다. 모르는 규칙과 깨진 줄은 버린다.
function clean(raw) {
  const data = empty();
  if (!raw || typeof raw !== 'object') return data;
  const at = (v) => Number.isFinite(v) && v > 0;
  for (const r of Array.isArray(raw.rules) ? raw.rules : []) if (r && criteria.isRule(r.key) && at(r.at) && !data.rules.some((x) => x.key === r.key)) data.rules.push({ key: r.key, at: r.at });
  for (const r of Array.isArray(raw.rejections) ? raw.rejections : []) if (r && isReason(r.reason) && at(r.at)) data.rejections.push({ reason: r.reason, at: r.at });
  for (const r of Array.isArray(raw.declined) ? raw.declined : []) if (r && criteria.isRule(r.key) && at(r.at)) data.declined.push({ key: r.key, at: r.at });
  return data;
}

// 저장하는 곳 두 가지. 둘 다 read() 와 write(data) 만 있다.
function fileStore(file = FILE) {
  return {
    read() {
      try {
        return clean(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch {
        return empty();
      }
    },
    write(data) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(clean(data), null, 1) + '\n');
    },
  };
}
function memoryStore() {
  let data = empty();
  return { read: () => clean(data), write: (next) => { data = clean(next); } };
}

const active = (store) => store.read().rules.map((r) => r.key); // 지금 쓰는 규칙의 이름들

// 거절 이유를 하나 더한다. 규칙을 물어볼 때가 되었으면 그 규칙의 이름을, 아니면 null 을 돌려준다.
//   물어보는 조건: 같은 이유로 7일 안에 2번 이상 거절 + 그 이유에 짝인 규칙이 있음 + 아직 없는 규칙 + 최근 7일 안에 그 규칙 제안을 거절하지 않음
function addRejection(store, reason, nowMs) {
  if (!isReason(reason)) return null;
  const data = store.read();
  const since = nowMs - NUM.windowDays * DAY_MS;
  data.rejections = data.rejections.filter((r) => r.at > since); // 오래된 것은 지운다
  data.rejections.push({ reason, at: nowMs });
  data.declined = data.declined.filter((d) => d.at > nowMs - NUM.quietDays * DAY_MS);
  store.write(data);
  const key = RULE_OF[reason];
  if (!key) return null;
  if (data.rejections.filter((r) => r.reason === reason).length < NUM.needed) return null;
  if (data.rules.some((r) => r.key === key)) return null;
  if (data.declined.some((d) => d.key === key)) return null;
  return key;
}

// 규칙을 더한다(사람이 승인한 뒤에만 부른다). 그 규칙을 만든 이유의 거절 기록은 지운다.
function addRule(store, key, nowMs) {
  if (!criteria.isRule(key)) return false;
  const data = store.read();
  if (!data.rules.some((r) => r.key === key)) data.rules.push({ key, at: nowMs });
  data.rejections = data.rejections.filter((r) => RULE_OF[r.reason] !== key);
  store.write(data);
  return true;
}

function removeRule(store, key) {
  const data = store.read();
  const before = data.rules.length;
  data.rules = data.rules.filter((r) => r.key !== key);
  store.write(data);
  return data.rules.length < before;
}

// 규칙 제안을 거절했다: 7일 동안 같은 규칙을 다시 묻지 않는다.
function decline(store, key, nowMs) {
  if (!criteria.isRule(key)) return;
  const data = store.read();
  data.declined = data.declined.filter((d) => d.key !== key);
  data.declined.push({ key, at: nowMs });
  store.write(data);
}

module.exports = { FILE, NUM, REASONS, RULE_OF, isReason, fileStore, memoryStore, active, addRejection, addRule, removeRule, decline };
