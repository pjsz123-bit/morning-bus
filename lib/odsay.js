'use strict';
// ODsay 대중교통 길찾기를 부르는 유일한 곳.
//   주소: https://api.odsay.com/v1/api/searchPubTransPathT  (SX, SY = 출발 경도, 위도 / EX, EY = 도착 경도, 위도)
// 키는 실행할 때만 .env의 ODSAY_KEY에서 읽고, 주소나 키를 오류 문구와 기록에 넣지 않는다.
// 하루에 부를 수 있는 횟수가 작으므로: 같은 출발지와 도착지는 저장해 둔 것을 쓰고, 하루 호출 수를 세서 한도를 넘으면 멈춘다.
// 저장 파일에는 좌표가 들어가므로 data/private/ 에만 둔다.

const fs = require('node:fs');
const path = require('node:path');

const API_URL = 'https://api.odsay.com/v1/api/searchPubTransPathT';
const PRIVATE_DIR = path.join(__dirname, '..', 'data', 'private');
const FILES = {
  cache: path.join(PRIVATE_DIR, 'odsay-cache.json'), // 같은 출발지와 도착지의 응답
  usage: path.join(PRIVATE_DIR, 'odsay-usage.json'), // 오늘 몇 번 불렀는지
  sample: path.join(PRIVATE_DIR, 'odsay-sample.json'), // 처음 성공한 진짜 응답 (만드는 동안 다시 쓴다)
};
const DAILY_LIMIT = 25;
const MIN_GAP_MS = 3 * 60 * 1000; // 진짜 호출 사이에 적어도 이만큼 쉰다 (위치가 튀어서 한도를 다 쓰지 않게)
const CACHE_MAX = 30;
const TIMEOUT_MS = 10000;

// kind: nokey(키 없음) / auth(인증 오류) / limit(오늘 한도) / wait(방금 불러서 쉬는 중) / near(집 근처) / none(길 없음)
//       api(API가 오류라고 답함) / network(연결 실패) / format(알 수 없는 답)
class OdsayError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'OdsayError';
    this.kind = kind;
  }
}

let cachedKey = null;

// 키에는 / 나 + 같은 글자가 있으므로 주소에 넣기 전에 encodeURIComponent 로 감싼다.
function loadKey() {
  if (cachedKey) return cachedKey;
  let raw = process.env.ODSAY_KEY || '';
  if (!raw) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    } catch {
      throw new OdsayError('nokey', '.env 파일을 찾지 못했습니다.');
    }
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?ODSAY_KEY\s*=\s*(.*)$/);
      if (m) raw = m[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  if (!raw) throw new OdsayError('nokey', '.env에 ODSAY_KEY 값이 비어 있습니다.');
  cachedKey = { raw, encoded: encodeURIComponent(raw) };
  return cachedKey;
}

// 혹시라도 글에 키가 섞여 있으면 지운다.
function scrub(text, key) {
  let out = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (key) out = out.split(key.raw).join('[키]').split(key.encoded).join('[키]');
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data) + '\n');
}

// 한국 시간의 오늘 날짜 "2026-12-23"
function todayKst(nowMs) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date(nowMs));
}

// 오늘 몇 번 불렀는지. 날짜가 바뀌면 0부터 다시 센다.
function usage({ usageFile = FILES.usage, now = Date.now, limit = DAILY_LIMIT } = {}) {
  const day = todayKst(now());
  const saved = readJson(usageFile);
  const count = saved && saved.day === day && Number.isInteger(saved.count) ? saved.count : 0;
  const lastAt = saved && Number.isFinite(saved.lastAt) ? saved.lastAt : 0; // 마지막으로 진짜 호출을 한 시각
  return { day, count, limit, lastAt };
}

// 좌표를 소수 셋째 자리(약 100m)로 맞춘 이름표. 가까운 곳에서 다시 찾으면 저장해 둔 것을 쓴다.
const round3 = (n) => (Math.round(n * 1000) / 1000).toFixed(3);
const cacheKey = (from, to) => `${round3(from.lat)},${round3(from.lng)}>${round3(to.lat)},${round3(to.lng)}`;

// ── 응답 해석 ──

// HTTP 200이어도 본문에 오류가 올 수 있다. 오류 모양은 객체일 수도 배열일 수도 있다.
function checkBody(data, key) {
  if (!data || typeof data !== 'object') throw new OdsayError('format', '길찾기 답을 읽지 못했습니다.');
  let err = data.error !== undefined ? data.error : data.result && data.result.error;
  if (Array.isArray(err)) err = err[0];
  if (err !== undefined && err !== null) {
    const code = String(typeof err === 'object' ? err.code ?? '' : '').trim();
    const msg = scrub(typeof err === 'object' ? err.msg ?? err.message ?? '' : err, key);
    if (code === '-98') throw new OdsayError('near', '집에서 700m 안에 있습니다. 걸어가면 됩니다.');
    if (code === '-99') throw new OdsayError('none', '여기서 집까지 가는 대중교통 길을 찾지 못했습니다.');
    if (['3', '4', '5'].includes(code)) throw new OdsayError('none', '근처에 정류장이 없어서 길을 찾지 못했습니다.');
    if (code === '6') throw new OdsayError('none', '길찾기를 지원하지 않는 지역입니다.');
    if (/apikey|auth|인증/i.test(msg)) throw new OdsayError('auth', `길찾기 인증에 실패했습니다. 키와 등록한 IP를 확인해 주세요. (${code} ${msg})`);
    throw new OdsayError('api', `길찾기 API가 오류를 알렸습니다. (${code} ${msg})`);
  }
  if (!data.result || typeof data.result !== 'object') throw new OdsayError('format', '길찾기 답을 읽지 못했습니다.');
  if (data.result.searchType === 1) throw new OdsayError('none', '도시 사이를 오가는 길은 아직 보여 주지 못합니다.');
  return data.result;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : null);
const TYPES = { 1: 'subway', 2: 'bus', 3: 'walk' };

function parseLeg(sub) {
  const type = TYPES[sub && sub.trafficType] || 'other';
  const lanes = (Array.isArray(sub.lane) ? sub.lane : sub.lane ? [sub.lane] : [])
    .map((l) => String((type === 'bus' ? l.busNo : l.name) ?? '').trim())
    .filter(Boolean);
  let line = '';
  if (type === 'subway') line = `지하철 ${(lanes[0] || '').replace(/^수도권\s*/, '')}`.trim();
  else if (type === 'bus') line = lanes[0] ? `버스 ${lanes[0]}${/번$/.test(lanes[0]) ? '' : '번'}` : '버스';
  else if (type === 'other') line = '기타 교통';
  return {
    type, line, lanes,
    min: num(sub.sectionTime) ?? 0,
    distanceM: num(sub.distance) ?? 0,
    from: String(sub.startName ?? ''),
    to: String(sub.endName ?? ''),
    stops: num(sub.stationCount),
  };
}

// 길 하나를 우리가 쓰는 모양으로 바꾼다.
function parsePath(p) {
  const info = (p && p.info) || {};
  const legs = (Array.isArray(p && p.subPath) ? p.subPath : []).map(parseLeg);
  const rides = legs.filter((l) => l.type !== 'walk');
  const totalMin = num(info.totalTime) ?? legs.reduce((sum, l) => sum + l.min, 0);
  const walkM = num(info.totalWalk) ?? legs.filter((l) => l.type === 'walk').reduce((sum, l) => sum + l.distanceM, 0);
  return {
    totalMin,
    transfers: Math.max(0, rides.length - 1), // 갈아타는 횟수
    walkM,
    label: rides.length > 0 ? rides.map((l) => l.line).join(' → ') : '걸어서',
    // 같은 길인지 견줄 때 쓰는 이름표 (탈것과 노선의 순서)
    signature: rides.map((l) => `${l.type}:${[...l.lanes].sort().join('|')}`).join('>'),
    legs,
  };
}

// 결과가 시간순이 아닐 수 있으므로 코드가 총 소요 시간으로 정렬한다.
function parseRoutes(data, key) {
  const result = checkBody(data, key);
  const paths = Array.isArray(result.path) ? result.path : result.path ? [result.path] : [];
  const routes = paths.map(parsePath).filter((r) => r.totalMin > 0);
  if (routes.length === 0) throw new OdsayError('none', '여기서 집까지 가는 대중교통 길을 찾지 못했습니다.');
  return routes.sort((a, b) => a.totalMin - b.totalMin || a.transfers - b.transfers || a.walkM - b.walkM);
}

// ── 호출 ──

async function fetchJson(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new OdsayError('network', '길찾기 서버에 연결하지 못했습니다.');
  }
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch {
    throw new OdsayError(res.status === 401 || res.status === 403 ? 'auth' : 'format', `길찾기 답을 읽지 못했습니다. (HTTP ${res.status})`);
  }
}

// from에서 to까지 가는 길을 빠른 순서로 돌려준다. 좌표는 { lat, lng }.
// 돌려주는 것: { routes, source: 'api' | 'cache' | 'sample', usage }
// deps: 시험에서 가짜 응답(fetchJson)과 임시 파일을 끼우는 용도.
async function searchRoutes({ from, to }, deps = {}) {
  const now = deps.now || Date.now;
  const files = { ...FILES, ...(deps.files || {}) };
  const limit = deps.limit ?? DAILY_LIMIT;
  const minGapMs = deps.minGapMs ?? MIN_GAP_MS;
  const useSample = deps.useSample ?? process.env.ODSAY_SAMPLE === '1';
  const usageOpts = { usageFile: files.usage, now, limit };

  // 만드는 동안: 저장해 둔 진짜 응답을 다시 쓴다. (어디서 찾든 같은 답이 나온다)
  if (useSample) {
    const sample = readJson(files.sample);
    if (!sample) throw new OdsayError('none', '저장해 둔 응답(odsay-sample.json)이 아직 없습니다.');
    return { routes: parseRoutes(sample.data), source: 'sample', usage: usage(usageOpts) };
  }

  const key = cacheKey(from, to);
  const day = todayKst(now());
  const cache = readJson(files.cache);
  const entries = cache && Array.isArray(cache.entries) ? cache.entries : [];
  const hit = entries.find((e) => e.key === key && e.day === day);
  if (hit) return { routes: parseRoutes(hit.data), source: 'cache', usage: usage(usageOpts) };

  const used = usage(usageOpts);
  if (used.count >= limit) {
    throw new OdsayError('limit', `오늘 길찾기를 ${limit}번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.`);
  }
  const sinceLast = now() - used.lastAt;
  if (sinceLast >= 0 && sinceLast < minGapMs) {
    const waitSec = Math.ceil((minGapMs - sinceLast) / 1000);
    throw new OdsayError('wait', `방금 길을 찾아서 ${Math.ceil(waitSec / 60)}분쯤 뒤에 다시 찾습니다.`);
  }
  const apiKey = deps.key ? { raw: deps.key, encoded: encodeURIComponent(deps.key) } : loadKey();
  // 실패해도 한 번으로 센다. (부르기 전에 먼저 적는다)
  writeJson(files.usage, { day: used.day, count: used.count + 1, lastAt: now() });

  const url = `${API_URL}?SX=${encodeURIComponent(from.lng)}&SY=${encodeURIComponent(from.lat)}&EX=${encodeURIComponent(to.lng)}&EY=${encodeURIComponent(to.lat)}&apiKey=${apiKey.encoded}`;
  let data;
  try {
    data = await (deps.fetchJson || fetchJson)(url);
  } catch (err) {
    if (err instanceof OdsayError) throw err;
    throw new OdsayError('network', '길찾기 서버에 연결하지 못했습니다.');
  }
  const routes = parseRoutes(data, apiKey);

  // 성공한 응답만 저장한다.
  writeJson(files.cache, { entries: [{ key, day, data }, ...entries.filter((e) => e.key !== key)].slice(0, CACHE_MAX) });
  if (!fs.existsSync(files.sample)) writeJson(files.sample, { savedAt: new Date(now()).toISOString(), data });
  return { routes, source: 'api', usage: usage(usageOpts) };
}

module.exports = { API_URL, DAILY_LIMIT, MIN_GAP_MS, FILES, OdsayError, cacheKey, checkBody, parseRoutes, usage, searchRoutes };
