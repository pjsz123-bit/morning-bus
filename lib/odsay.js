'use strict';
// ODsay 대중교통 길찾기와 역·정류장 이름 검색을 부르는 유일한 곳.
//   길찾기: https://api.odsay.com/v1/api/searchPubTransPathT  (SX, SY = 출발 경도, 위도 / EX, EY = 도착 경도, 위도)
//   이름 검색: https://api.odsay.com/v1/api/searchStation  (stationName = 2글자 이상, stationClass = 종류)
//   시간표: busLaneDetail(버스 노선 첫차·막차), searchSubwaySchedule(역 시간표), trainServiceTime(기차 시각과 요금). 하루 8번까지, 7일 동안 저장해 다시 쓴다
// 키는 실행할 때만 .env의 ODSAY_KEY에서 읽고, 주소나 키를 오류 문구와 기록에 넣지 않는다.
// 하루에 부를 수 있는 횟수가 작으므로: 같은 출발지와 도착지는 저장해 둔 것을 쓰고, 하루 호출 수를 세서 한도를 넘으면 멈춘다.
// 저장 파일에는 좌표가 들어가므로 data/private/ 에만 둔다.

const fs = require('node:fs');
const path = require('node:path');
const fareRules = require('./fare');

const API_URL = 'https://api.odsay.com/v1/api/searchPubTransPathT';
const SEARCH_URL = 'https://api.odsay.com/v1/api/searchStation';
const TRAIN_URL = 'https://api.odsay.com/v1/api/trainTerminals'; // 기차역 이름 검색 (terminalName)
const PRIVATE_DIR = path.join(__dirname, '..', 'data', 'private');
const FILES = {
  cache: path.join(PRIVATE_DIR, 'odsay-cache.json'), // 같은 출발지와 도착지의 응답
  usage: path.join(PRIVATE_DIR, 'odsay-usage.json'), // 오늘 몇 번 불렀는지
  sample: path.join(PRIVATE_DIR, 'odsay-sample.json'), // 처음 성공한 진짜 응답 (만드는 동안 다시 쓴다)
  search: path.join(PRIVATE_DIR, 'odsay-search-cache.json'), // 같은 검색어의 응답 (검색어가 들어가므로 여기에만 둔다)
  timetable: path.join(PRIVATE_DIR, 'odsay-timetables.json'), // 버스 노선 첫차·막차, 역 시간표, 기차 시각 (7일 동안 다시 쓴다)
};
// 시간표 (공식 안내 lab.odsay.com/guide/releaseReference 에서 확인)
//   bus: busLaneDetail (busID)  /  subway: searchSubwaySchedule (stationID, wayCode 1 상행 2 하행)  /  train: trainServiceTime (startStationID, endStationID)
const TIMETABLE_URLS = {
  bus: 'https://api.odsay.com/v1/api/busLaneDetail',
  subway: 'https://api.odsay.com/v1/api/searchSubwaySchedule',
  train: 'https://api.odsay.com/v1/api/trainServiceTime',
};
const TIMETABLE_DAILY_LIMIT = 8; // 시간표 호출은 하루에 이만큼만. 길찾기·검색과 합친 한도(DAILY_LIMIT)도 함께 지킨다
const TIMETABLE_KEEP_MS = 7 * 24 * 60 * 60 * 1000; // 받은 시간표는 7일 동안 다시 쓴다
const TIMETABLE_MAX = 80;
const DAILY_LIMIT = 25;
const MIN_GAP_MS = 3 * 60 * 1000; // 진짜 호출 사이에 적어도 이만큼 쉰다 (위치가 튀어서 한도를 다 쓰지 않게)
const CACHE_MAX = 30;
const TIMEOUT_MS = 10000;

// kind: nokey(키 없음) / auth(인증 오류) / limit(오늘 한도) / wait(방금 불러서 쉬는 중) / near(목적지 근처) / none(길 없음) / short(검색어가 짧음)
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
  const timetable = saved && saved.day === day && Number.isInteger(saved.timetable) ? saved.timetable : 0; // 그 가운데 시간표 호출
  return { day, count, limit, lastAt, timetable, timetableLimit: TIMETABLE_DAILY_LIMIT };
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
    if (code === '-98') throw new OdsayError('near', '목적지에서 700m 안에 있습니다. 걸어가면 됩니다.');
    if (code === '-99') throw new OdsayError('none', '여기서 목적지까지 가는 대중교통 길을 찾지 못했습니다.');
    if (['3', '4', '5'].includes(code)) throw new OdsayError('none', '근처에 정류장이 없어서 길을 찾지 못했습니다.');
    if (code === '6') throw new OdsayError('none', '길찾기를 지원하지 않는 지역입니다.');
    if (/apikey|auth|인증/i.test(msg)) throw new OdsayError('auth', `길찾기 인증에 실패했습니다. 키와 등록한 IP를 확인해 주세요. (${code} ${msg})`);
    throw new OdsayError('api', `길찾기 API가 오류를 알렸습니다. (${code} ${msg})`);
  }
  if (!data.result || typeof data.result !== 'object') throw new OdsayError('format', '길찾기 답을 읽지 못했습니다.');
  return data.result;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : null);
// 시내: 1 지하철, 2 버스, 3 걷기. 도시 사이: 4 기차, 5 고속버스, 6 시외버스, 7 비행기. (진짜 응답으로 확인: 4, 5, 6)
const TYPES = { 1: 'subway', 2: 'bus', 3: 'walk', 4: 'train', 5: 'expressbus', 6: 'intercitybus', 7: 'air' };
const INTERCITY_LINES = { train: '기차', expressbus: '고속버스', intercitybus: '시외버스', air: '비행기' };
// 문서의 열차 종류. 1번은 수서에서 떠나는 열차에도 붙어 있어서 KTX·SRT로 적는다.
const TRAIN_NAMES = { 1: 'KTX·SRT', 2: '새마을', 3: '무궁화', 4: '누리로', 5: '통근열차', 6: 'ITX', 7: 'ITX-청춘', 8: 'SRT' };
const point = (lat, lng) => (num(lat) !== null && num(lng) !== null ? { lat: num(lat), lng: num(lng) } : null);

function parseLeg(sub) {
  const type = TYPES[sub && sub.trafficType] || 'other';
  const lanes = (Array.isArray(sub.lane) ? sub.lane : sub.lane ? [sub.lane] : [])
    .map((l) => String((type === 'bus' ? l.busNo : l.name) ?? '').trim())
    .filter(Boolean);
  let line = '';
  if (type === 'subway') line = `지하철 ${(lanes[0] || '').replace(/^수도권\s*/, '')}`.trim();
  else if (type === 'bus') line = lanes[0] ? `버스 ${lanes[0]}${/번$/.test(lanes[0]) ? '' : '번'}` : '버스';
  else if (type === 'other') line = '기타 교통';
  else if (INTERCITY_LINES[type]) {
    line = (type === 'train' && TRAIN_NAMES[sub.trainType]) || INTERCITY_LINES[type];
    lanes.push(`${line}|${String(sub.startName ?? '')}>${String(sub.endName ?? '')}`); // 같은 길인지 견줄 때만 쓴다
  }
  // 지도에 그릴 점. 버스·지하철은 지나는 정류장마다, 기차·고속버스는 출발역과 도착역만 온다. 걷기 구간에는 좌표가 없다. (진짜 응답으로 확인)
  const fromPoint = point(sub.startY, sub.startX);
  const toPoint = point(sub.endY, sub.endX);
  const stations = sub.passStopList && Array.isArray(sub.passStopList.stations) ? sub.passStopList.stations : [];
  const through = stations.map((s) => point(s && s.y, s && s.x)).filter(Boolean);
  return {
    type, line, lanes,
    fromPoint, // 타는 곳과 내리는 곳의 좌표
    toPoint,
    points: through.length >= 2 ? through : [fromPoint, toPoint].filter(Boolean), // 화면의 지도에만 쓴다. 기록과 AI에게는 보내지 않는다
    min: num(sub.sectionTime) ?? 0,
    distanceM: num(sub.distance) ?? 0,
    from: String(sub.startName ?? ''),
    to: String(sub.endName ?? ''),
    stops: num(sub.stationCount),
    // 시간표를 찾을 때 쓰는 번호. 버스: 노선 번호들과 타는 정류장 / 지하철: 타는 역과 방향(1 상행, 2 하행). 화면, 기록, AI에게는 보내지 않는다.
    ...(type === 'bus' && sub.startID !== undefined ? { ids: { busIDs: (Array.isArray(sub.lane) ? sub.lane : []).map((l) => l.busID).filter((v) => v !== undefined && v !== null), stopID: sub.startID } } : {}),
    ...(type === 'subway' && sub.startID !== undefined && sub.wayCode !== undefined ? { ids: { stationID: sub.startID, wayCode: sub.wayCode } } : {}),
  };
}

// 길 하나를 우리가 쓰는 모양으로 바꾼다.
function parsePath(p) {
  const info = (p && p.info) || {};
  const legs = (Array.isArray(p && p.subPath) ? p.subPath : []).map(parseLeg);
  const rides = legs.filter((l) => l.type !== 'walk');
  const totalMin = num(info.totalTime) ?? legs.reduce((sum, l) => sum + l.min, 0);
  const walkM = num(info.totalWalk) ?? legs.filter((l) => l.type === 'walk').reduce((sum, l) => sum + l.distanceM, 0);
  // 요금(원). 시내 길은 info.payment, 다른 도시 길은 info.totalPayment 로 온다. (진짜 응답으로 확인) 없거나 0이면 모르는 것으로 둔다.
  const paid = num(info.payment) ?? num(info.totalPayment);
  const given = paid !== null && paid > 0 ? Math.round(paid) : null;
  // 대경선이 낀 길은 길찾기가 기본요금만 주므로 요금표의 규칙으로 직접 계산한다(lib/fare.js). 계산할 수 없으면 null 이고 받은 값을 쓴다.
  const calc = fareRules.routeFare(legs, given);
  return {
    totalMin,
    transfers: Math.max(0, rides.length - 1), // 갈아타는 횟수
    walkM,
    fare: calc ?? given,
    fareCalc: calc !== null, // 우리가 계산한 요금인지 (화면에 "약"으로 적는다)
    label: rides.length > 0 ? rides.map((l) => l.line).join(' → ') : '걸어서',
    // 같은 길인지 견줄 때 쓰는 이름표 (탈것과 노선의 순서)
    signature: rides.map((l) => `${l.type}:${[...l.lanes].sort().join('|')}`).join('>'),
    legs,
    intercity: rides.some((l) => Boolean(INTERCITY_LINES[l.type])), // 기차, 고속버스처럼 도시 사이를 가는 길
    mixed: num(p && p.pathType) === 20, // 기차와 버스를 갈아타는 길 (갈아타는 사이의 이동은 들어 있지 않다)
    startName: rides.length > 0 ? rides[0].from : '',
    endName: rides.length > 0 ? rides[rides.length - 1].to : '',
    startPoint: rides.length > 0 ? rides[0].fromPoint : null,
    endPoint: rides.length > 0 ? rides[rides.length - 1].toPoint : null,
  };
}

// 결과가 시간순이 아닐 수 있으므로 코드가 총 소요 시간으로 정렬한다.
function parseRoutes(data, key) {
  const result = checkBody(data, key);
  const paths = Array.isArray(result.path) ? result.path : result.path ? [result.path] : [];
  const routes = paths.map(parsePath).filter((r) => r.totalMin > 0);
  if (routes.length === 0) throw new OdsayError('none', '여기서 목적지까지 가는 대중교통 길을 찾지 못했습니다.');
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
//   deps.gap === false: 한 번의 길찾기 안에서 이어서 부르는 두 번째 호출(출발역까지)은 3분 쉬기를 따지지 않는다.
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
    throw new OdsayError('limit', `오늘 검색과 길찾기를 ${limit}번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.`);
  }
  const sinceLast = now() - used.lastAt;
  if (deps.gap !== false && sinceLast >= 0 && sinceLast < minGapMs) {
    const waitSec = Math.ceil((minGapMs - sinceLast) / 1000);
    const wait = new OdsayError('wait', `방금 길을 찾아서 ${Math.ceil(waitSec / 60)}분쯤 뒤에 다시 찾습니다.`);
    wait.waitSec = waitSec; // 화면에 남은 시간을 보여 줄 때 쓴다
    throw wait;
  }
  const apiKey = deps.key ? { raw: deps.key, encoded: encodeURIComponent(deps.key) } : loadKey();
  // 실패해도 한 번으로 센다. (부르기 전에 먼저 적는다)
  writeJson(files.usage, { day: used.day, count: used.count + 1, lastAt: now(), timetable: used.timetable });

  const url = `${API_URL}?SX=${encodeURIComponent(from.lng)}&SY=${encodeURIComponent(from.lat)}&EX=${encodeURIComponent(to.lng)}&EY=${encodeURIComponent(to.lat)}&apiKey=${apiKey.encoded}`;
  let data;
  try {
    data = await (deps.fetchJson || fetchJson)(url);
  } catch (err) {
    if (err instanceof OdsayError) throw err;
    throw new OdsayError('network', '길찾기 서버에 연결하지 못했습니다.');
  }
  checkBody(data, apiKey);
  // 오류가 아닌 응답만 저장한다.
  writeJson(files.cache, { entries: [{ key, day, data }, ...entries.filter((e) => e.key !== key)].slice(0, CACHE_MAX) });
  const routes = parseRoutes(data, apiKey);
  if (!fs.existsSync(files.sample)) writeJson(files.sample, { savedAt: new Date(now()).toISOString(), data });
  return { routes, source: 'api', usage: usage(usageOpts) };
}

// ── 역·정류장 이름 검색 ──

const SEARCH_CACHE_MAX = 60;
const ALL_CLASSES = '1:2:3:4:6'; // 버스 정류장, 지하철역, 기차역, 고속버스터미널, 시외버스터미널
const STATION_KINDS = { 1: 'bus', 2: 'subway', 3: 'train', 4: 'expressbus', 5: 'air', 6: 'intercitybus' };
const searchKey = (name) => String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// 검색 결과를 우리가 쓰는 모양으로 바꾼다. x = 경도, y = 위도.
function parseStations(data, key) {
  const result = checkBody(data, key);
  const list = Array.isArray(result.station) ? result.station : result.station ? [result.station] : [];
  return list.map((s) => ({
    name: String(s.stationName ?? '').trim(),
    kind: STATION_KINDS[s.stationClass] || 'other',
    lat: num(s.y),
    lng: num(s.x),
    area: [s.do, s.gu, s.dong].map((v) => String(v ?? '').trim()).filter(Boolean).join(' '),
    line: String(s.laneName ?? '').trim(),
  })).filter((s) => s.name && s.lat !== null && s.lng !== null);
}

// 이름으로 역·정류장을 찾는다. 같은 검색어는 저장해 둔 것을 쓴다. 하루 한도는 길찾기와 함께 센다.
// 돌려주는 것: { stations, source: 'api' | 'cache', usage }
async function searchStations(name, deps = {}) {
  const now = deps.now || Date.now;
  const files = { ...FILES, ...(deps.files || {}) };
  const limit = deps.limit ?? DAILY_LIMIT;
  const usageOpts = { usageFile: files.usage, now, limit };
  const classes = deps.classes || ALL_CLASSES; // 찾을 종류. 예: '3' = 기차역만
  const term = searchKey(name);
  const key = classes === ALL_CLASSES ? term : `${term}#${classes}`; // 저장할 때의 이름표
  if ([...term].length < 2) throw new OdsayError('short', '검색어를 두 글자 이상 넣어 주세요.');

  const cache = readJson(files.search);
  const entries = cache && Array.isArray(cache.entries) ? cache.entries : [];
  const hit = entries.find((e) => e.key === key);
  if (hit) return { stations: parseStations(hit.data), source: 'cache', usage: usage(usageOpts) };

  const used = usage(usageOpts);
  if (used.count >= limit) throw new OdsayError('limit', `오늘 검색과 길찾기를 ${limit}번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.`);
  const apiKey = deps.key ? { raw: deps.key, encoded: encodeURIComponent(deps.key) } : loadKey();
  // 실패해도 한 번으로 센다. 검색은 사람이 버튼을 눌러서 하므로 3분 쉬기에는 넣지 않는다(lastAt 그대로).
  writeJson(files.usage, { day: used.day, count: used.count + 1, lastAt: used.lastAt, timetable: used.timetable });

  const url = `${SEARCH_URL}?stationName=${encodeURIComponent(term)}&stationClass=${encodeURIComponent(classes)}&displayCnt=20&startNO=1&apiKey=${apiKey.encoded}`;
  let data;
  try {
    data = await (deps.fetchJson || fetchJson)(url);
  } catch (err) {
    if (err instanceof OdsayError) throw err;
    throw new OdsayError('network', '검색 서버에 연결하지 못했습니다.');
  }
  const stations = parseStations(data, apiKey);
  writeJson(files.search, { entries: [{ key, data }, ...entries.filter((e) => e.key !== key)].slice(0, SEARCH_CACHE_MAX) });
  return { stations, source: 'api', usage: usage(usageOpts) };
}

// ── 기차역 이름 검색 ──
// 이름 검색(searchStation)에는 기차역이 나오지 않아서, 기차역만 찾는 기능을 따로 부른다.

// result 는 역의 목록이다. 하나만 오면 객체일 수 있다. x = 경도, y = 위도.
function parseTrainStations(data, key) {
  if (data && Array.isArray(data.result)) data = { ...data, result: { list: data.result } };
  const result = checkBody(data, key);
  const list = Array.isArray(result.list) ? result.list : result.stationName !== undefined ? [result] : [];
  // 기차역은 "역"이 빠진 이름으로 온다(예: "가상"). 다른 결과와 나란히 보이게 "역"을 붙인다.
  const withYeok = (n) => (n && !n.endsWith('역') ? `${n}역` : n);
  return list.map((s) => ({ name: withYeok(String(s.stationName ?? '').trim()), kind: 'train', lat: num(s.y), lng: num(s.x), area: '', line: '' }))
    .filter((s) => s.name && s.lat !== null && s.lng !== null);
}

// 이름으로 기차역을 찾는다. 같은 검색어는 저장해 둔 것을 쓰고, 하루 한도는 함께 센다.
// 돌려주는 것: { stations, source: 'api' | 'cache', usage }
async function searchTrainStations(name, deps = {}) {
  const now = deps.now || Date.now;
  const files = { ...FILES, ...(deps.files || {}) };
  const limit = deps.limit ?? DAILY_LIMIT;
  const usageOpts = { usageFile: files.usage, now, limit };
  const term = searchKey(name);
  const key = `${term}#train`;
  if ([...term].length < 2) throw new OdsayError('short', '검색어를 두 글자 이상 넣어 주세요.');

  const cache = readJson(files.search);
  const entries = cache && Array.isArray(cache.entries) ? cache.entries : [];
  const hit = entries.find((e) => e.key === key);
  if (hit) return { stations: parseTrainStations(hit.data), source: 'cache', usage: usage(usageOpts) };

  const used = usage(usageOpts);
  if (used.count >= limit) throw new OdsayError('limit', `오늘 검색과 길찾기를 ${limit}번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.`);
  const apiKey = deps.key ? { raw: deps.key, encoded: encodeURIComponent(deps.key) } : loadKey();
  writeJson(files.usage, { day: used.day, count: used.count + 1, lastAt: used.lastAt, timetable: used.timetable }); // 실패해도 한 번으로 센다

  const url = `${TRAIN_URL}?terminalName=${encodeURIComponent(term)}&apiKey=${apiKey.encoded}`;
  let data;
  try {
    data = await (deps.fetchJson || fetchJson)(url);
  } catch (err) {
    if (err instanceof OdsayError) throw err;
    throw new OdsayError('network', '검색 서버에 연결하지 못했습니다.');
  }
  const stations = parseTrainStations(data, apiKey);
  writeJson(files.search, { entries: [{ key, data }, ...entries.filter((e) => e.key !== key)].slice(0, SEARCH_CACHE_MAX) });
  return { stations, source: 'api', usage: usage(usageOpts) };
}

// 저장해 둔 기차역 검색 결과에서, 이 좌표(목적지)가 기차역인지 찾는다. 호출하지 않는다.
// 돌려주는 것: { id, name, lat, lng, arrivals: [{ id, name, lat, lng }] (이 역과 바로 이어지는 역들) } 또는 null
function savedTrainStation(point, deps = {}) {
  const files = { ...FILES, ...(deps.files || {}) };
  const maxM = deps.maxM ?? 300;
  const saved = readJson(files.search);
  const far = (a, b) => Math.hypot((a.lat - b.lat) * 111000, (a.lng - b.lng) * 111000 * Math.cos((a.lat * Math.PI) / 180));
  const station = (s) => ({ id: s.stationID, name: String(s.stationName ?? '').trim(), lat: num(s.y), lng: num(s.x) });
  for (const e of saved && Array.isArray(saved.entries) ? saved.entries : []) {
    if (!/#train$/.test(String(e.key))) continue;
    const result = e.data && e.data.result;
    for (const raw of Array.isArray(result) ? result : result && Array.isArray(result.list) ? result.list : result ? [result] : []) {
      const s = station(raw);
      if (s.id === undefined || s.lat === null || s.lng === null || far(s, point) > maxM) continue;
      const arrivals = (Array.isArray(raw.arrivalTerminals) ? raw.arrivalTerminals : []).map(station).filter((a) => a.id !== undefined && a.lat !== null && a.lng !== null);
      if (arrivals.length > 0) return { ...s, arrivals };
    }
  }
  return null;
}

// 버스 노선 응답에서 쓸 것만 남긴다 (정류장 이름과 좌표는 저장하지 않는다).
function slimTimetable(kind, result) {
  if (kind !== 'bus') return result;
  const stations = Array.isArray(result.station) ? result.station : result.station ? [result.station] : [];
  return { busID: result.busID, busFirstTime: result.busFirstTime, busLastTime: result.busLastTime, busInterval: result.busInterval, station: stations.map((s) => ({ stationID: s.stationID, stationDistance: s.stationDistance })) };
}

// 저장해 둔 시간표(7일 안)를 한꺼번에 읽는다. 호출하지 않는다. 돌려주는 것: Map(이름표 → 응답)
function savedTimetables(deps = {}) {
  const now = deps.now || Date.now;
  const files = { ...FILES, ...(deps.files || {}) };
  const saved = readJson(files.timetable);
  return new Map((saved && Array.isArray(saved.entries) ? saved.entries : []).filter((e) => now() - e.savedAt < TIMETABLE_KEEP_MS && now() >= e.savedAt).map((e) => [e.key, e.data]));
}

// ── 시간표 ──
// 시간표 하나의 이름표. ids: 버스는 { busID }, 역은 { stationID, wayCode }, 기차는 { startID, endID }
function timetableKey(kind, ids) {
  if (kind === 'bus') return `bus:${ids.busID}`;
  if (kind === 'subway') return `subway:${ids.stationID}:${ids.wayCode}`;
  return `train:${ids.startID}>${ids.endID}`;
}

// 저장해 둔 시간표(7일 안)를 돌려준다. 없으면 null. 호출하지 않는다.
function savedTimetable(kind, ids, deps = {}) {
  const now = deps.now || Date.now;
  const files = { ...FILES, ...(deps.files || {}) };
  const saved = readJson(files.timetable);
  const hit = (saved && Array.isArray(saved.entries) ? saved.entries : []).find((e) => e.key === timetableKey(kind, ids) && now() - e.savedAt < TIMETABLE_KEEP_MS && now() >= e.savedAt);
  return hit ? hit.data : null;
}

// 시간표 하나를 받는다. 7일 안에 받은 것이 있으면 그것을 쓴다. 하루 8번, 길찾기와 합쳐 25번을 넘으면 멈춘다.
// 사람이 버튼을 누르거나 길을 찾은 뒤에 이어서 부르므로 3분 쉬기에는 넣지 않는다(lastAt 그대로).
// 돌려주는 것: { data: 응답의 result, source: 'api' | 'cache', usage }
async function fetchTimetable(kind, ids, deps = {}) {
  if (!TIMETABLE_URLS[kind]) throw new OdsayError('format', '모르는 시간표 종류입니다.');
  const now = deps.now || Date.now;
  const files = { ...FILES, ...(deps.files || {}) };
  const limit = deps.limit ?? DAILY_LIMIT;
  const usageOpts = { usageFile: files.usage, now, limit };
  const cached = savedTimetable(kind, ids, deps);
  if (cached) return { data: cached, source: 'cache', usage: usage(usageOpts) };

  const used = usage(usageOpts);
  if (used.timetable >= TIMETABLE_DAILY_LIMIT) throw new OdsayError('limit', `오늘 시간표를 ${TIMETABLE_DAILY_LIMIT}번 받아서 멈췄습니다. 내일 다시 받을 수 있습니다.`);
  if (used.count >= limit) throw new OdsayError('limit', `오늘 검색과 길찾기를 ${limit}번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.`);
  const apiKey = deps.key ? { raw: deps.key, encoded: encodeURIComponent(deps.key) } : loadKey();
  writeJson(files.usage, { day: used.day, count: used.count + 1, lastAt: used.lastAt, timetable: used.timetable + 1 }); // 실패해도 한 번으로 센다

  const query = kind === 'bus' ? `busID=${encodeURIComponent(ids.busID)}`
    : kind === 'subway' ? `stationID=${encodeURIComponent(ids.stationID)}&wayCode=${encodeURIComponent(ids.wayCode)}`
      : `startStationID=${encodeURIComponent(ids.startID)}&endStationID=${encodeURIComponent(ids.endID)}`;
  let data;
  try {
    data = await (deps.fetchJson || fetchJson)(`${TIMETABLE_URLS[kind]}?${query}&apiKey=${apiKey.encoded}`);
  } catch (err) {
    if (err instanceof OdsayError) throw err;
    throw new OdsayError('network', '시간표 서버에 연결하지 못했습니다.');
  }
  const result = checkBody(data, apiKey);
  const saved = readJson(files.timetable);
  const key = timetableKey(kind, ids);
  const entries = (saved && Array.isArray(saved.entries) ? saved.entries : []).filter((e) => e.key !== key && now() - e.savedAt < TIMETABLE_KEEP_MS);
  const slim = slimTimetable(kind, result);
  writeJson(files.timetable, { entries: [{ key, savedAt: now(), data: slim }, ...entries].slice(0, TIMETABLE_MAX) });
  return { data: slim, source: 'api', usage: usage(usageOpts) };
}

module.exports = { savedTrainStation, savedTimetables, slimTimetable, TIMETABLE_URLS, TIMETABLE_DAILY_LIMIT, TIMETABLE_KEEP_MS, timetableKey, savedTimetable, fetchTimetable, API_URL, SEARCH_URL, TRAIN_URL, parseTrainStations, searchTrainStations, DAILY_LIMIT, MIN_GAP_MS, FILES, OdsayError, cacheKey, checkBody, parseRoutes, parseStations, usage, searchRoutes, searchStations };
