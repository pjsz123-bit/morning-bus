'use strict';
// "지금 나에게 맞는 길"의 기준. 기준은 사람이 정하고, 순서 정하기·거르기·여유 계산은 모두 여기서 코드가 한다. AI에게 계산시키지 않는다.
//   - 내 기준 네 가지: 빠르게 / 환승 적게 / 걷기 적게 / 요금 싸게
//   - 오늘 사정으로 정한 한도: 걷기 최대 m, 환승 최대 번 (사람이 승인한 뒤에만 쓰인다)
//   - 약속 시각: 여유 있음 / 빠듯함 / N분 늦음
// 숫자는 아래 NUM 한 곳에만 둔다.

const trip = require('./trip');

const NUM = {
  minGainMin: 3, // 이만큼 이상 빨라야 "더 빠른 길"이다 (빠르게의 조건)
  slowerOkMin: 5, // 환승·걷기가 줄면 이만큼 느려도 후보로 둔다
  walkLessM: 200, // 걷기가 이만큼 넘게 줄어야 "걷기가 줄었다"고 본다
  tightMin: 10, // 약속 시각까지의 여유가 이만큼 이하면 "빠듯함"
  maxCandidates: 3,
  walkMaxRange: [100, 2000], // AI가 제안할 수 있는 "걷기 최대"의 범위(m)
  transferMaxRange: [0, 4], // AI가 제안할 수 있는 "환승 최대"의 범위(번)
  noteMax: 60, // 오늘 사정 한 줄의 글자 수
  ruleGainMin: 5, // 내 규칙 "N분 넘게 빠를 때만 제안": 이 값보다 많이 빨라야 한다
};
const DEFAULT = 'fast';
const LABELS = { fast: '빠르게', transfers: '환승 적게', walk: '걷기 적게', fare: '요금 싸게' };
const KEYS = Object.keys(LABELS);
// 버튼으로 고르는 오늘 사정과, 그 사정에 AI가 고를 수 있는 기준. 맨 앞이 그 칩의 첫 번째 기준이다(AI의 답이 두 번 벗어나면 이것을 쓴다).
// 직접 쓴 사정은 제한이 없다.
const SITUATION_CRITERIA = {
  '짐이 많아요': ['walk', 'transfers'],
  '비가 와요': ['walk'],
  '급해요': ['fast'],
  '다리가 아파요': ['walk', 'transfers'],
};
const SITUATIONS = Object.keys(SITUATION_CRITERIA);
const allowedFor = (note) => (Object.hasOwn(SITUATION_CRITERIA, note) ? SITUATION_CRITERIA[note] : null); // 칩이 아니면 null(제한 없음)

// ── 내 규칙 ──
// 거절이 쌓여 사람이 승인한 규칙. Agent에게 넘길 후보를 거를 때 "지금 기준"과 함께 쓴다. 거르기는 아래 candidates 한 곳에서 한다.
//   blocks(길, 지금 길, 빨라지는 분): 이 길을 후보에서 빼야 하면 true
const RULES = {
  noMoreTransfers: { label: '환승이 늘어나는 길은 제안하지 않기', ask: '환승이 늘어나는 길은 앞으로 제안하지 않을까요?', blocks: (r, cur) => r.transfers > cur.transfers },
  noMoreWalk: { label: '걷기가 늘어나는 길은 제안하지 않기', ask: '걷기가 늘어나는 길은 앞으로 제안하지 않을까요?', blocks: (r, cur) => r.walkM > cur.walkM },
  noPricier: { label: '더 비싼 길은 제안하지 않기', ask: '더 비싼 길은 앞으로 제안하지 않을까요?', blocks: (r, cur) => knownFare(r) !== null && knownFare(cur) !== null && knownFare(r) > knownFare(cur) },
  minGain: { label: `${NUM.ruleGainMin}분 넘게 빠를 때만 제안하기`, ask: `앞으로는 ${NUM.ruleGainMin}분 넘게 빠를 때만 제안할까요?`, blocks: (r, cur, gainMin) => gainMin <= NUM.ruleGainMin },
};
const isRule = (key) => typeof key === 'string' && Object.hasOwn(RULES, key);
const IDS = ['A', 'B', 'C'];

const isKey = (key) => typeof key === 'string' && Object.hasOwn(LABELS, key);
const knownFare = (r) => (Number.isFinite(r.fare) && r.fare > 0 ? r.fare : null);

// AI가 제안한 기준을 검사한다. 허용한 세 칸만 꺼내고, 하나라도 범위를 벗어나면 통째로 버린다(null).
//   raw: { criterion, walkMaxM, transferMax }  한도는 없어도 된다(null)
function validate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isKey(raw.criterion)) return null;
  const limit = (v, [min, max]) => (v === null || v === undefined ? null : Number.isInteger(v) && v >= min && v <= max ? v : undefined);
  const walkMaxM = limit(raw.walkMaxM, NUM.walkMaxRange);
  const transferMax = limit(raw.transferMax, NUM.transferMaxRange);
  if (walkMaxM === undefined || transferMax === undefined) return null;
  return { criterion: raw.criterion, walkMaxM, transferMax };
}

// "걷기 적게 · 걷기 300m 이하 · 환승 1번 이하"
function describe(c) {
  return [LABELS[c.criterion], c.walkMaxM !== null && c.walkMaxM !== undefined ? `걷기 ${c.walkMaxM}m 이하` : '', c.transferMax !== null && c.transferMax !== undefined ? `환승 ${c.transferMax}번 이하` : ''].filter(Boolean).join(' · ');
}

// 한도(걷기 최대, 환승 최대) 안의 길인지
function withinLimits(route, c) {
  if (Number.isFinite(c.walkMaxM) && route.walkM > c.walkMaxM) return false;
  if (Number.isFinite(c.transferMax) && route.transfers > c.transferMax) return false;
  return true;
}

// 기준에 따라 두 길을 견준다 (앞에 올 길이 음수).
function byCriterion(criterion) {
  const time = (a, b) => a.totalMin - b.totalMin || a.transfers - b.transfers || a.walkM - b.walkM;
  if (criterion === 'transfers') return (a, b) => a.transfers - b.transfers || time(a, b);
  if (criterion === 'walk') return (a, b) => a.walkM - b.walkM || time(a, b);
  if (criterion === 'fare') return (a, b) => (knownFare(a) === null) - (knownFare(b) === null) || (knownFare(a) ?? 0) - (knownFare(b) ?? 0) || time(a, b);
  return time;
}

// ── 약속 시각 ──
// deadlineAt 과 arriveAt 은 같은 눈금의 분이다(실시간은 1970년부터 센 분, 재생은 그날의 분).
// 돌려주는 것: { status: 'ok' | 'tight' | 'late', spareMin, text }   약속이 없으면 null
function margin(deadlineAt, arriveAt) {
  if (!Number.isFinite(deadlineAt) || !Number.isFinite(arriveAt)) return null;
  const spareMin = Math.floor(deadlineAt - arriveAt);
  if (spareMin < 0) return { status: 'late', spareMin, text: `${-spareMin}분 늦음` };
  if (spareMin <= NUM.tightMin) return { status: 'tight', spareMin, text: '빠듯함' };
  return { status: 'ok', spareMin, text: '여유 있음' };
}
const pressed = (m) => Boolean(m) && m.status !== 'ok'; // 빠듯하거나 늦는다

// ── 길 순서 ──
// 처음 계획을 고를 때 쓴다. 앞에 올수록 좋은 길이다.
//   1) 막차가 끊겼을 수 있는 길은 뒤로  2) 한도를 넘는 길은 뒤로
//   3) 가장 빠른 길로도 빠듯하거나 늦으면: 약속 시각 안에 도착하는 길 먼저, 그다음은 빠른 순서(가장 덜 늦는 길)
//   4) 아니면 기준 순서
// opts: { departAt: 출발 시각, deadlineAt: 약속 시각 }
function order(routes, c, { departAt = null, deadlineAt = null } = {}) {
  const hasDeadline = Number.isFinite(deadlineAt) && Number.isFinite(departAt);
  const fastest = routes.length > 0 ? Math.min(...routes.map((r) => r.totalMin)) : 0;
  const rush = hasDeadline && pressed(margin(deadlineAt, departAt + fastest));
  const onTime = (r) => departAt + r.totalMin <= deadlineAt;
  const cmp = rush ? byCriterion('fast') : byCriterion(c.criterion);
  return [...routes].sort((a, b) => Boolean(a.ended) - Boolean(b.ended)
    || !withinLimits(a, c) - !withinLimits(b, c)
    || (rush ? !onTime(a) - !onTime(b) : 0)
    || cmp(a, b));
}

// ── Agent 후보 ──
// 지금 계획(plan)과 견줘 기준에 맞는 길만 고른다. 최대 3개.
//   빠르게: 3분 이상 빠른 길
//   환승 적게: 환승이 늘어나는 길은 빼고, 환승이 줄면 5분 느려도 후보
//   걷기 적게: 걷기가 늘어나는 길은 빼고, 200m 넘게 줄면 5분 느려도 후보
//   요금 싸게: 더 비싼 길과 요금을 모르는 길은 뺀다
//   한도를 넘는 길과 막차가 끊겼을 수 있는 길은 언제나 뺀다
//   지금 길이 약속 시각에 빠듯하거나 늦으면: 약속 시각 안에 도착하는 길을 먼저 놓고, 지금 길이 늦는데 조금이라도 빨리 가는 길도 후보로 둔다
// 돌려주는 것: { current, list: [{ id, route, gainMin(음수면 느려짐), fareDiff }], filtered: 3분 이상 빠르지만 기준에 맞지 않아 뺀 길의 수, margin }
//   rules: 내 규칙의 이름들. 기준에 맞는 길 가운데 규칙에 걸리는 길을 뺀다. ruled: 그렇게 뺀 길의 수
function candidates(plan, routes, nowMin, c, { deadlineAt = null, rules = [] } = {}) {
  const current = trip.remaining(plan, routes, nowMin);
  const cur = current.route;
  const now = margin(deadlineAt, nowMin + current.minutes);
  const rush = pressed(now);
  const onTime = (r) => nowMin + r.totalMin <= deadlineAt;
  const fits = (r) => {
    if (!withinLimits(r, c)) return false;
    if (c.criterion === 'transfers') return r.transfers <= cur.transfers;
    if (c.criterion === 'walk') return r.walkM <= cur.walkM;
    if (c.criterion === 'fare') return knownFare(r) !== null && (knownFare(cur) === null || knownFare(r) <= knownFare(cur));
    return true;
  };
  const better = (r, gain) => {
    if (gain >= NUM.minGainMin) return true;
    if (c.criterion === 'transfers' && r.transfers < cur.transfers && gain >= -NUM.slowerOkMin) return true;
    if (c.criterion === 'walk' && cur.walkM - r.walkM > NUM.walkLessM && gain >= -NUM.slowerOkMin) return true;
    if (now && now.status === 'late' && gain >= 1) return true; // 늦는 중이면 1분이라도 빨리 가는 길
    return false;
  };
  const others = routes.filter((r) => r !== cur && r.signature !== cur.signature && !r.ended)
    .map((route) => ({ route, gainMin: current.minutes - route.totalMin }));
  const cmp = byCriterion(rush ? 'fast' : c.criterion);
  const mine = rules.filter(isRule);
  const blocked = (x) => mine.some((key) => RULES[key].blocks(x.route, cur, x.gainMin));
  const good = others.filter((x) => fits(x.route) && better(x.route, x.gainMin));
  const list = good.filter((x) => !blocked(x))
    .sort((a, b) => (rush ? !onTime(a.route) - !onTime(b.route) : 0) || cmp(a.route, b.route))
    .slice(0, NUM.maxCandidates)
    .map((x, i) => ({ id: IDS[i], route: x.route, gainMin: x.gainMin, fareDiff: trip.fareDiffText(cur.fare, x.route.fare, trip.fareApprox(cur, x.route)) }));
  const out = others.filter((x) => x.gainMin >= NUM.minGainMin && !fits(x.route)).sort((a, b) => b.gainMin - a.gainMin);
  // 가장 빠른데도 뺀 길이 왜 기준에 맞지 않는지: "환승 2번 늘어남", "걷기 300m 늘어남", "약 400원 비쌈", "요금 모름", "걷기 700m", "환승 2번"
  const why = (r) => {
    if (c.criterion === 'transfers' && r.transfers > cur.transfers) return `환승 ${r.transfers - cur.transfers}번 늘어남`;
    if (c.criterion === 'walk' && r.walkM > cur.walkM) return `걷기 ${r.walkM - cur.walkM}m 늘어남`;
    if (c.criterion === 'fare' && knownFare(r) === null) return '요금 모름';
    if (c.criterion === 'fare' && knownFare(cur) !== null && knownFare(r) > knownFare(cur)) return trip.fareDiffText(cur.fare, r.fare, trip.fareApprox(cur, r));
    if (c.walkMaxM !== null && c.walkMaxM !== undefined && r.walkM > c.walkMaxM) return `걷기 ${r.walkM}m`;
    if (c.transferMax !== null && c.transferMax !== undefined && r.transfers > c.transferMax) return `환승 ${r.transfers}번`;
    return '';
  };
  return { current, list, filtered: out.length, filteredWhy: out.length > 0 ? why(out[0].route) : '', ruled: good.filter(blocked).length, margin: now };
}

// ── 길 종류: 가장 빠른 길 / 가장 싼 길 / 환승 적은 길 / 덜 걷는 길 ──
// 화면 맨 위는 언제나 가장 빠른 길이다. 나머지 종류는 그 아래에 카드로 보여 주고, 사람이 고른 길의 종류가 Agent의 기준이 된다.
const KIND_LABELS = { fast: '가장 빠른 길', fare: '가장 싼 길', transfers: '환승 적은 길', walk: '덜 걷는 길' };
const KIND_ORDER = ['fast', 'fare', 'transfers', 'walk']; // 화면에 놓는 순서
const KIND_BADGES = { fast: '가장 빠름', fare: '가장 쌈', transfers: '환승 가장 적음', walk: '가장 덜 걸음' }; // 한 길이 여러 종류일 때 합쳐 적는 글

// 그 종류에서 가장 좋은 길. 막차가 끊겼을 수 있는 길은 다른 길이 있으면 빼고, "가장 싼 길"은 요금을 아는 길에서만 고른다. 없으면 null.
// 값이 같으면 더 빠른 길이 이긴다(그래서 가장 빠른 길과 값이 같으면 가장 빠른 길이 그 종류도 겸한다).
function bestOf(routes, kind) {
  const running = routes.filter((r) => !r.ended);
  let pool = running.length > 0 ? running : routes;
  if (kind === 'fare') pool = pool.filter((r) => knownFare(r) !== null);
  return [...pool].sort(byCriterion(kind))[0] || null;
}

// 화면에 보여 줄 길들: 맨 앞이 가장 빠른 길. 같은 길이 여러 종류면 하나로 합친다.
// 돌려주는 것: [{ route, kinds: ['fast', 'fare'] }, { route, kinds: ['transfers', 'walk'] }, ...]
function highlights(routes) {
  const list = [];
  for (const kind of KIND_ORDER) {
    const route = bestOf(routes, kind);
    if (!route) continue;
    const same = list.find((x) => x.route === route);
    if (same) same.kinds.push(kind);
    else list.push({ route, kinds: [kind] });
  }
  return list;
}

// 가장 빠른 길(base)과 견준 차이를 글로: "25분 더 걸림 · 약 1,750원 쌈 · 환승 1번 적음 · 걷기 150m 적음". 같은 것은 적지 않는다.
//   minutes: route 의 걸리는 시간을 다르게 볼 때(지금 가는 길의 남은 시간)
function diffText(base, route, minutes = route.totalMin) {
  const more = (d, unit, up, down) => (d === 0 ? '' : `${Math.abs(d)}${unit} ${d > 0 ? up : down}`);
  const t = Math.round(minutes - base.totalMin);
  const fare = trip.fareDiffText(base.fare, route.fare, trip.fareApprox(base, route));
  const tr = route.transfers - base.transfers;
  const walk = route.walkM - base.walkM;
  return [more(t, '분', '더 걸림', '빠름'), fare === '요금 같음' ? '' : fare, tr === 0 ? '' : `환승 ${more(tr, '번', '많음', '적음')}`, walk === 0 ? '' : `걷기 ${more(walk, 'm', '많음', '적음')}`].filter(Boolean).join(' · ');
}

module.exports = { SITUATION_CRITERIA, allowedFor, RULES, isRule, KIND_LABELS, KIND_BADGES, bestOf, highlights, diffText, NUM, DEFAULT, LABELS, KEYS, SITUATIONS, isKey, validate, describe, withinLimits, margin, pressed, order, candidates };
