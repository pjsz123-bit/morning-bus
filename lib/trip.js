'use strict';
// 목적지까지 가는 길의 계산과 판단. AI 없이 코드만 한다. (목적지는 집, 검색으로 고른 역·정류장 무엇이든 된다)
//   - 지난번에 찾은 곳에서 50m 넘게(그리고 위치 오차보다 크게) 움직였을 때만 다시 찾는다
//   - 타는 시각이 밤늦으면 "막차가 끊겼을 수 있음"을 붙이고 그런 길을 뒤로 보낸다
//   - 지금 계획의 남은 시간을 계산하고, 그보다 3분 이상 빠른 길만 후보로 뽑는다 (최대 3개)
//   - 다른 도시로 갈 때는 "출발역까지 가는 길"과 "기차·고속버스 구간"을 따로 받아 하나로 합친다

const { meters } = require('./live');

const MOVE_M = 50; // 이만큼 넘게 움직여야 다시 찾는다 (값은 여기 한 곳에만 둔다)
// 막차 어림: 구간을 타는 시각이 이 사이(밤 11시 30분 ~ 새벽 5시 30분)이면 막차가 끊겼을 수 있다고 본다. 기준은 여기 한 곳에만 둔다.
const LAST_RIDE = {
  fromMin: 23 * 60 + 30, toMin: 5 * 60 + 30, types: ['subway', 'train', 'bus'], // 시간표가 없을 때의 어림: 이 시간에 타는 구간
  lookupFromMin: 21 * 60, // 타는 시각이 이때부터 toMin 사이인 구간만 시간표를 받아 본다 (하루 호출 수를 아끼려고)
  lookupRoutes: 4, // 시간표를 받아 볼 길의 수 (앞에서부터)
  lookupLanes: 2, // 한 구간에 버스가 여러 대면 앞의 몇 대까지 받아 볼지
  dayStartMin: 4 * 60, // 새벽 4시 전은 전날 운행으로 본다
  busMinPerKm: 4, // 버스 막차는 기점 출발 시각만 알 수 있다. 내 정류장까지 1km에 많아야 이만큼 걸린다고 보고, 그 뒤면 "지남"으로 본다
};
const LAST_RIDE_FLAG = '막차가 끊겼을 수 있음';
const LAST_RIDE_WARNING = '지금은 막차가 끊겼을 수 있어요. 운행 시간을 확인하세요.';
const FARE_NOTE = '길찾기 제공 값 · 거리 추가 요금이 빠질 수 있음';
const FARE_CALC_NOTE = '대경선 요금표 기준으로 계산 · 실제와 다를 수 있음'; // 우리가 계산한 요금(lib/fare.js)일 때
const MIN_GAIN_MIN = 3; // 이만큼 이상 빨라져야 후보가 된다
const MAX_CANDIDATES = 3;
const IDS = ['A', 'B', 'C'];
const REACH_M = 700; // 역이 이 안에 있으면 그 역이 곧 목적지(또는 지금 있는 곳)라고 본다. 길찾기가 700m 안은 길을 주지 않는 것과 같은 기준
const ACCESS_MIN_PER_KM = 3; // 출발역을 고를 때만 쓰는 어림: 출발역까지 직선으로 1km에 3분
const INTERCITY_MOVE_M = 5000; // 기차 구간을 찾은 곳에서 이만큼 넘게 움직이면 출발역이 바뀔 수 있으므로 기차 구간도 다시 찾는다

// { lat, lng } 가 쓸 수 있는 좌표인지
function validPoint(p) {
  return Boolean(p) && typeof p.lat === 'number' && typeof p.lng === 'number'
    && Number.isFinite(p.lat) && Number.isFinite(p.lng)
    && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0);
}

// 지난번에 찾은 곳(last)에서 얼마나 움직였는지(m). 처음이면 null.
function movedMeters(last, now) {
  return last ? meters(last, now) : null;
}

// 다시 찾아야 하는지: 처음이거나, 50m 넘게 움직였을 때만.
// accuracyM: 브라우저가 알려 준 위치 오차(m). 오차보다 작은 움직임은 위치가 튄 것일 수 있어서 이동으로 치지 않는다.
function movedEnough(last, now, minM = MOVE_M, accuracyM = 0) {
  const d = movedMeters(last, now);
  const acc = Number.isFinite(accuracyM) && accuracyM > 0 ? accuracyM : 0;
  return d === null || (d > minM && d > acc);
}

// 42 → "42분", 72 → "1시간 12분", 120 → "2시간"
function duration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  if (h === 0) return `${m}분`;
  return m % 60 === 0 ? `${h}시간` : `${h}시간 ${m % 60}분`;
}

// 하루 안의 분(0~1439) → "9:32". 자정을 넘으면 다시 0시부터 센다.
function clock(minOfDay) {
  const m = ((Math.round(minOfDay) % 1440) + 1440) % 1440;
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

// 큰 글씨 한 줄: "가상역까지 1시간 12분"
function headline(name, minutes) {
  return `${name}까지 ${duration(minutes)}`;
}

const BADGES = { walk: '걷기', bus: '버스', subway: '지하철', train: '기차', expressbus: '고속버스', intercitybus: '시외버스', air: '비행기', other: '기타' };

// 구간을 화면에 차례대로 보여 줄 모양으로 바꾼다. [{ type, badge, title, detail, time }]
function legCards(route) {
  return route.legs.map((leg) => {
    const badge = BADGES[leg.type] || BADGES.other;
    if (leg.type === 'walk') return { type: 'walk', badge, title: '걷기', detail: leg.distanceM ? `${leg.distanceM}m` : '', time: duration(leg.min) };
    const where = leg.from && leg.to ? `${leg.from} → ${leg.to}` : '';
    const stops = leg.stops ? `${leg.stops}정거장` : '';
    return { type: BADGES[leg.type] ? leg.type : 'other', badge, title: leg.line, detail: [where, stops, leg.note || ''].filter(Boolean).join(' · '), time: duration(leg.min), ...(leg.ended ? { flag: leg.endedText || LAST_RIDE_FLAG } : {}) };
  });
}

// ── 다른 도시로 가는 길 ──

// 기차·고속버스 길 가운데 쓸 것을 고른다.
//   - 기차와 버스를 갈아타는 길(mixed)은 갈아타는 사이의 이동이 빠져 있어 시간을 믿을 수 없으므로 뺀다
//   - 도착역이 목적지에서 700m 안인 길이 있으면 그런 길만 쓴다 (reaches: true). 없으면 모두 쓰고, 화면에 "역에서 목적지까지는 들어 있지 않다"고 적는다
// 돌려주는 것: { routes(빠른 순서), reaches, droppedFar, droppedMixed }
function pickIntercity(routes, dest) {
  const usable = routes.filter((r) => r.intercity && !r.mixed && validPoint(r.startPoint) && validPoint(r.endPoint));
  const droppedMixed = routes.filter((r) => r.intercity && r.mixed).length;
  const reaching = usable.filter((r) => meters(r.endPoint, dest) <= REACH_M);
  const kept = reaching.length > 0 ? reaching : usable;
  return {
    routes: [...kept].sort((a, b) => a.totalMin - b.totalMin),
    reaches: reaching.length > 0,
    droppedFar: reaching.length > 0 ? usable.length - reaching.length : 0,
    droppedMixed,
  };
}

// 어느 역에서 탈지 고른다. 출발역마다 가는 길을 따로 부르면 한도를 너무 많이 쓰므로,
// "기차 시간 + 출발역까지의 직선 거리(1km에 3분으로 어림)"가 가장 작은 길의 출발역을 고르고, 그 역에서 떠나는 길만 빠른 순서로 돌려준다.
function fromNearestStation(routes, here) {
  if (routes.length === 0) return [];
  const score = (r) => r.totalMin + (meters(here, r.startPoint) / 1000) * ACCESS_MIN_PER_KM;
  const best = [...routes].sort((a, b) => score(a) - score(b))[0];
  return routes.filter((r) => r.startName === best.startName).sort((a, b) => a.totalMin - b.totalMin);
}

// ── 요금 ──
// 요금 계산은 코드가 한다. AI에게는 계산한 차이를 글로 넘긴다.
const knownFare = (fare) => (Number.isFinite(fare) && fare > 0 ? fare : null);
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

// "요금 3,400원부터". 요금을 모르면 빈 글.
// 길찾기가 준 값에는 거리 추가 요금이 빠져 있을 수 있어서(진짜 응답으로 확인: 70km 길에 기본요금만 옴) "부터"를 붙인다. 직접 계산하지는 않는다.
// calc: 우리가 요금표로 계산한 요금(대경선이 낀 길)이면 "요금 약 3,250원"으로 적는다.
function fareText(fare, calc = false) {
  if (knownFare(fare) === null) return '';
  return calc ? `요금 약 ${won(fare)}` : `요금 ${won(fare)}부터`;
}

// 카드 아래 작은 글. 요금을 모르면 빈 글.
function fareNote(route) {
  if (knownFare(route.fare) === null) return '';
  return route.fareCalc ? FARE_CALC_NOTE : FARE_NOTE;
}

// AI에게 보내는 요금 글: "3,400원". 모르면 빈 글.
function fareAmount(fare) {
  return knownFare(fare) === null ? '' : won(fare);
}

// 지금 길과 견준 요금 차이: "1,000원 비쌈", "600원 쌈", "요금 같음". 한쪽이라도 모르면 빈 글.
// approx: 한쪽이라도 우리가 계산한 어림 요금("요금 약 …")이면 차이에도 "약"을 붙인다.
function fareDiffText(currentFare, otherFare, approx = false) {
  if (knownFare(currentFare) === null || knownFare(otherFare) === null) return '';
  const diff = otherFare - currentFare;
  return diff === 0 ? '요금 같음' : `${approx ? '약 ' : ''}${won(Math.abs(diff))} ${diff > 0 ? '비쌈' : '쌈'}`;
}
const fareApprox = (a, b) => Boolean((a && a.fareCalc) || (b && b.fareCalc));

// 출발역까지 가는 길(first)과 기차·고속버스 구간(inter)을 하나의 길로 합친다. first 가 null 이면 이미 출발역에 있는 것이다.
// 합친 시간에는 기차를 기다리는 시간이 들어 있지 않다.
function combine(first, inter) {
  const head = first || { totalMin: 0, transfers: 0, walkM: 0, fare: 0, label: '걸어서', signature: '', legs: [] };
  const firstRides = head.legs.filter((l) => l.type !== 'walk').length;
  const interRides = inter.legs.filter((l) => l.type !== 'walk').length;
  return {
    ...inter,
    totalMin: head.totalMin + inter.totalMin,
    transfers: Math.max(0, firstRides + interRides - 1),
    walkM: head.walkM + (inter.walkM || 0),
    // 출발역까지 걸어가면 기차 요금만, 타고 가면 둘을 더한다. 한쪽이라도 모르면 모르는 것으로 둔다(틀린 합계를 보여 주지 않는다).
    fare: firstRides === 0 ? knownFare(inter.fare) : knownFare(head.fare) !== null && knownFare(inter.fare) !== null ? head.fare + inter.fare : null,
    fareCalc: Boolean((firstRides > 0 && head.fareCalc) || inter.fareCalc),
    label: [firstRides > 0 ? head.label : '', inter.label].filter(Boolean).join(' → '),
    signature: [head.signature, inter.signature].filter(Boolean).join('>'),
    legs: [...head.legs, ...inter.legs],
    intercity: true,
  };
}

// 기차 구간을 찾은 곳(at)에서 멀리 움직였으면 기차 구간도 다시 찾아야 한다.
function intercityStale(at, now, maxM = INTERCITY_MOVE_M) {
  return !at || meters(at, now) > maxM;
}

// 지금 계획(plan)으로 가면 앞으로 몇 분 남았는지.
//   다시 찾은 결과에 같은 길(또는 이미 한 구간을 탄 뒤의 나머지 길)이 있으면 그 시간을 쓴다.
//   없으면 "처음 시간 - 지난 시간"으로 계산한다.
// plan: { route, setAtMin },  nowMin: 지금 시각(분)
function remaining(plan, routes, nowMin) {
  const sig = plan.route.signature;
  const same = sig ? routes.find((r) => r.signature === sig || (r.signature && sig.endsWith(`>${r.signature}`))) : null;
  if (same) return { minutes: same.totalMin, route: same, how: 'found' };
  const passed = Math.max(0, Math.floor(nowMin - plan.setAtMin));
  if (passed === 0) return { minutes: plan.route.totalMin, route: plan.route, how: 'elapsed' };
  // 지난 시간만큼 앞 구간을 덜어 낸다. 그래야 화면의 구간 시각이 지금 시각부터 차례로 맞는다. 덜어 낼 수 없으면 시각을 숨기게 표시한다.
  const legs = legsAfter(plan.route, passed);
  return { minutes: Math.max(0, plan.route.totalMin - passed), route: { ...plan.route, ...(legs ? { legs } : { noTimes: true }) }, how: 'elapsed' };
}

// 처음 찾은 길에서 passedMin 분이 지난 뒤의 남은 구간. 다 지난 구간은 빼고, 지나는 중인 구간은 남은 시간만 둔다.
// 표시만 바꾼다: 길의 환승 횟수, 걷는 거리, 요금, 걸리는 시간(견주는 값)은 건드리지 않는다.
// 구간 시간을 모르거나 구간 시간의 합이 걸리는 시간과 다르면 계산할 수 없으므로 null.
function legsAfter(route, passedMin) {
  const legs = route.legs || [];
  if (legs.length === 0 || legs.some((leg) => !Number.isFinite(leg.min) || leg.min < 0)) return null;
  if (legs.reduce((sum, leg) => sum + leg.min, 0) !== route.totalMin) return null;
  let left = passedMin;
  const out = [];
  for (const leg of legs) {
    if (left >= leg.min && leg.min > 0) { left -= leg.min; continue; }
    if (left === 0) { out.push(leg); continue; }
    const min = leg.min - left;
    // 지나는 중인 구간: 걷기는 거리를 남은 시간만큼 줄이고, 탈것은 남은 정거장 수를 모르므로 뺀다.
    out.push(leg.type === 'walk'
      ? { ...leg, min, ...(leg.distanceM ? { distanceM: Math.max(10, Math.round((leg.distanceM * min) / leg.min / 10) * 10) } : {}) }
      : { ...leg, min, stops: 0 });
    left = 0;
  }
  return out.length > 0 ? out : null;
}

// 지금 계획보다 3분 이상 빠른 길을 빠른 순서로 최대 3개 뽑는다.
// 돌려주는 것: { current: { minutes, route, how }, list: [{ id, route, gainMin, fareDiff }] }   fareDiff: "1,000원 비쌈" 같은 글(모르면 빈 글)
function candidates(plan, routes, nowMin, { minGainMin = MIN_GAIN_MIN, max = MAX_CANDIDATES } = {}) {
  const current = remaining(plan, routes, nowMin);
  const list = routes
    .filter((r) => r !== current.route && r.signature !== current.route.signature)
    .filter((r) => !r.ended) // 막차가 끊겼을 수 있는 길은 더 빠른 길로 권하지 않는다
    .map((route) => ({ route, gainMin: current.minutes - route.totalMin, fareDiff: fareDiffText(current.route.fare, route.fare, fareApprox(current.route, route)) }))
    .filter((c) => c.gainMin >= minGainMin)
    .sort((a, b) => a.route.totalMin - b.route.totalMin)
    .slice(0, max)
    .map((c, i) => ({ id: IDS[i], ...c }));
  return { current, list };
}

// ── 심야버스 ──
// 길찾기는 지금 그 버스가 다니는지 따지지 않아서, 낮에도 심야버스가 든 길이 나온다.
// 버스 이름으로 어림잡는다: 이름에 "심야"가 있거나 N으로 시작하고 숫자가 이어지는 버스. (놓치는 버스가 있을 수 있다)
const isNightBus = (name) => /심야/.test(String(name)) || /^N\d/i.test(String(name));
// 밤 11시 ~ 새벽 4시. hour: 한국 시간의 시(0~23)
const isNightHour = (hour) => hour >= 23 || hour < 4;

// 심야 시간이 아니면 심야버스를 타야만 하는 길을 뺀다. (같은 구간에 다른 버스도 있으면 남긴다)
// 돌려주는 것: { routes, dropped: 뺀 길의 수 }
function withoutNightBuses(routes, hour) {
  if (isNightHour(hour)) return { routes, dropped: 0 };
  const kept = routes.filter((r) => !r.legs.some((leg) => leg.type === 'bus' && leg.lanes.length > 0 && leg.lanes.every(isNightBus)));
  return { routes: kept, dropped: routes.length - kept.length };
}

// ── 막차 ──
// 길찾기 응답에는 첫차·막차 칸이 없다(진짜 응답으로 확인). 그래서 구간마다 타는 시각을 계산해 어림으로 판단한다.
// 하루 안의 분(자정을 넘으면 다시 0부터)이 막차가 끊겼을 수 있는 시간인지
function isLastRideTime(minOfDay, rule = LAST_RIDE) {
  const m = ((Math.floor(minOfDay) % 1440) + 1440) % 1440;
  return m >= rule.fromMin || m < rule.toMin;
}

// 길마다, 구간마다 타는 시각(출발 시각 + 앞 구간까지의 분)을 보고 표시를 붙인다. 표시가 붙은 길은 뒤로 보낸다(그 안의 순서는 그대로).
//   지하철·기차·일반 버스 구간에만 붙인다. 심야버스가 다니는 구간은 밤에 정상으로 다니는 것으로 본다.
//   받은 길은 고치지 않고 새로 만들어 돌려준다: 구간에 ended, 길에 ended (true / false)
// tables(kind, ids): 시간표가 있으면 { kind, first, last, km } (lib/timetable.js), 없으면 null. 시간표가 있는 구간은 어림 대신 시간표로 판단한다.
//   구간에 endedText("막차 23:14 지남"), endedSure(시간표로 확실한가) 가 붙고, 길에도 같은 이름으로 붙는다.
function markLastRides(routes, departMin, rule = LAST_RIDE, tables = null) {
  const marked = routes.map((route) => {
    let at = departMin;
    const legs = route.legs.map((leg) => {
      const night = leg.type === 'bus' && leg.lanes.some(isNightBus);
      const guess = rule.types.includes(leg.type) && !night && isLastRideTime(at, rule);
      const known = tables && leg.ids && !night ? timetableVerdict(leg, at, tables, rule, guess) : null;
      at += leg.min;
      if (known) return { ...leg, ended: known.ended, ...(known.ended ? { endedText: known.text, endedSure: known.sure } : {}) };
      return { ...leg, ended: guess };
    });
    const first = legs.find((l) => l.ended);
    return { ...route, legs, ended: Boolean(first), ...(first && first.endedText ? { endedText: first.endedText, endedSure: legs.filter((l) => l.ended).every((l) => l.endedSure) } : {}) };
  });
  return [...marked.filter((r) => !r.ended), ...marked.filter((r) => r.ended)];
}

// 시간표로 한 구간을 판단한다. at: 타는 시각(분). 돌려주는 것: { ended, sure, text } 또는 null(시간표가 없어 어림을 써야 함)
//   지하철: 내가 타는 역, 그 방향의 첫차·막차라서 확실하다.
//   버스: 기점에서 떠나는 시각만 안다. 타는 시각이 기점 막차 시각보다 이르면 확실히 탈 수 있고,
//         "기점 막차 + 내 정류장까지 걸릴 시간(1km에 4분으로 넉넉히)"보다 늦으면 지난 것으로 본다. 그 사이는 "지났을 수 있음"이다.
//         버스가 여러 대인 구간은 한 대라도 다니면 탈 수 있다. 시간표를 모르는 버스는 어림(guess)을 쓴다.
function timetableVerdict(leg, at, tables, rule, guess) {
  const m = ((Math.floor(at) % 1440) + 1440) % 1440;
  const s = m < rule.dayStartMin ? m + 1440 : m;
  if (leg.type === 'subway') {
    const t = tables('subway', leg.ids);
    if (!t) return null;
    if (s < t.first) return { ended: true, sure: true, text: `첫차 ${clock(t.first)} 전` };
    return s > t.last ? { ended: true, sure: true, text: `막차 ${clock(t.last)} 지남` } : { ended: false, sure: true, text: '' };
  }
  if (leg.type !== 'bus' || !Array.isArray(leg.ids.busIDs) || leg.ids.busIDs.length === 0) return null;
  const verdicts = leg.ids.busIDs.map((busID) => {
    const t = tables('bus', { busID, stopID: leg.ids.stopID });
    if (!t) return { ended: guess, sure: false, text: LAST_RIDE_FLAG, known: false };
    if (s < t.first) return { ended: true, sure: true, text: `첫차 전 · 기점 ${clock(t.first)} 출발`, known: true };
    if (s <= t.last) return { ended: false, sure: true, text: '', known: true };
    const passed = t.km !== null && s > t.last + Math.ceil(t.km * rule.busMinPerKm);
    return { ended: true, sure: passed, text: `${passed ? '막차 지남' : '막차가 지났을 수 있음'} · 기점 ${clock(t.last)} 출발`, known: true };
  });
  if (!verdicts.some((v) => v.known)) return null;
  const running = verdicts.find((v) => !v.ended);
  if (running) return { ended: false, sure: running.sure, text: '' };
  const unsure = verdicts.find((v) => !v.sure);
  return unsure ? { ended: true, sure: false, text: unsure.text } : { ended: true, sure: true, text: verdicts[verdicts.length - 1].text };
}

// 시간표를 받아 볼 구간들. 밤늦게(또는 새벽에) 타는 지하철·버스 구간만, 앞의 길부터 차례로. 같은 것은 한 번만.
// 돌려주는 것: [{ kind: 'bus', ids: { busID } } | { kind: 'subway', ids: { stationID, wayCode } }]
function lastRideLookups(routes, departMin, rule = LAST_RIDE) {
  const out = [];
  const seen = new Set();
  const add = (kind, ids, key) => { if (!seen.has(key)) { seen.add(key); out.push({ kind, ids }); } };
  for (const route of routes.slice(0, rule.lookupRoutes)) {
    let at = departMin;
    for (const leg of route.legs) {
      const m = ((Math.floor(at) % 1440) + 1440) % 1440;
      at += leg.min;
      if (!leg.ids || !(m >= rule.lookupFromMin || m < rule.toMin)) continue;
      if (leg.type === 'subway') add('subway', { stationID: leg.ids.stationID, wayCode: leg.ids.wayCode }, `s:${leg.ids.stationID}:${leg.ids.wayCode}`);
      if (leg.type === 'bus' && !leg.lanes.some(isNightBus)) for (const busID of (leg.ids.busIDs || []).slice(0, rule.lookupLanes)) add('bus', { busID }, `b:${busID}`);
    }
  }
  return out;
}

// 길 카드에 적을 막차 안내. 시간표로 확실하면 그 시각을, 아니면 어림 안내를 적는다.
function lastRideWarning(route) {
  if (!route.ended) return '';
  if (!route.endedText) return LAST_RIDE_WARNING;
  return route.endedSure ? `이 길은 지금 탈 수 없어요 (${route.endedText}).` : `${route.endedText}. 운행 시간을 확인하세요.`;
}

// ── 기차 비교 ──
const TRAIN_BOARD_MIN = 3; // 역에 닿은 뒤 기차를 타기까지 적어도 이만큼은 있어야 한다
const TRAIN_HEADS = 2; // 역까지 가는 길은 빠른 것부터 이만큼만 견준다

// 역까지 가는 길(heads, 이미 역이면 [null])마다 다음 기차를 붙여 길을 만든다. 기다리는 시간이 걸리는 시간에 들어간다.
//   list: 오늘의 기차(lib/timetable.js 의 trains), departMin: 떠나는 시각(그날의 분), station: { from, to, fromPoint, toPoint }
// 돌려주는 것: 빠른 순서의 길들. 탈 수 있는 기차가 없으면 빈 목록.
function trainRoutes(heads, list, departMin, station) {
  const out = [];
  for (const head of heads.slice(0, TRAIN_HEADS)) {
    const atStation = departMin + (head ? head.totalMin : 0);
    const next = list.find((t) => t.dep >= atStation + TRAIN_BOARD_MIN);
    if (!next) continue;
    const wait = next.dep - atStation;
    const leg = {
      type: 'train', line: `${next.name} ${clock(next.dep)} 출발`, lanes: [`${next.name}|${station.from}>${station.to}`], min: wait + next.rideMin, distanceM: 0,
      from: station.from, to: station.to, stops: null, note: `기다림 ${duration(wait)} 포함`, timed: true,
      fromPoint: station.fromPoint, toPoint: station.toPoint, points: [station.fromPoint, station.toPoint].filter(Boolean),
    };
    const train = { totalMin: wait + next.rideMin, transfers: 0, walkM: 0, fare: next.fare, label: next.name, signature: `train:${next.no}:${next.dep}`, legs: [leg], startName: station.from, endName: station.to };
    // combine 은 기차 기다리는 시간이 빠진 길(intercity)을 만드는 데 쓰던 것이라, 여기서는 기다림이 들어 있다는 표시(viaTrain)로 바꾼다.
    out.push({ ...combine(head, train), intercity: false, viaTrain: true, ended: Boolean(head && head.ended), trainDep: next.dep });
  }
  return out.sort((a, b) => a.totalMin - b.totalMin);
}

// AI와 기록에 보내도 되는 내용만 꺼낸다. 좌표와 정류장 이름은 넣지 않는다. fare 는 요금(원), 모르면 null.
function summary(route, minutes = route.totalMin) {
  return { label: route.label, minutes, transfers: route.transfers, walkM: route.walkM, fare: knownFare(route.fare), ...(route.fareCalc && knownFare(route.fare) !== null ? { fareCalc: true } : {}) };
}

// ── 지도 ──
// 길 하나를 지도에 그릴 선과 점으로 바꾼다. 화면(브라우저)에만 보낸다. 기록과 AI에게는 summary()만 쓴다.
//   타는 구간: 정류장을 차례로 곧게 이은 선 (도로 모양이 아니다)
//   걷기 구간: 좌표가 오지 않으므로 앞 구간의 끝(없으면 출발 위치)과 뒤 구간의 처음(없으면 목적지)을 잇는다
//   좌표를 모르는 구간과 그 앞뒤의 걷기는 그리지 않는다
// 돌려주는 것: { legs: [{ type, points: [[lat, lng], ...] }], stops: [[lat, lng], ...] (타고 내리는 곳) }
function mapLegs(route, origin, dest) {
  const pair = (p) => [Math.round(p.lat * 1e6) / 1e6, Math.round(p.lng * 1e6) / 1e6];
  const pts = route.legs.map((leg) => (leg.type !== 'walk' && Array.isArray(leg.points) ? leg.points.filter(validPoint) : []));
  const legs = [];
  const stops = [];
  route.legs.forEach((leg, i) => {
    if (leg.type !== 'walk') {
      if (pts[i].length < 2) return;
      legs.push({ type: BADGES[leg.type] ? leg.type : 'other', points: pts[i].map(pair) });
      stops.push(pair(pts[i][0]), pair(pts[i][pts[i].length - 1]));
      return;
    }
    // 바로 앞뒤의 타는 구간을 찾는다. 그 구간의 좌표를 모르면 엉뚱한 곳을 잇게 되므로 이 걷기 선은 그리지 않는다.
    let prev = i - 1;
    while (prev >= 0 && route.legs[prev].type === 'walk') prev -= 1;
    let next = i + 1;
    while (next < route.legs.length && route.legs[next].type === 'walk') next += 1;
    if ((prev >= 0 && pts[prev].length < 2) || (next < route.legs.length && pts[next].length < 2)) return;
    const a = prev >= 0 ? pts[prev][pts[prev].length - 1] : origin;
    const b = next < route.legs.length ? pts[next][0] : dest;
    if (validPoint(a) && validPoint(b) && (a.lat !== b.lat || a.lng !== b.lng)) legs.push({ type: 'walk', points: [pair(a), pair(b)] });
  });
  return { legs, stops };
}

module.exports = { lastRideLookups, lastRideWarning, trainRoutes, TRAIN_BOARD_MIN, TRAIN_HEADS, legsAfter, fareApprox, FARE_CALC_NOTE, fareNote, LAST_RIDE, LAST_RIDE_FLAG, LAST_RIDE_WARNING, FARE_NOTE, isLastRideTime, markLastRides, fareAmount, fareText, fareDiffText, mapLegs, MOVE_M, MIN_GAIN_MIN, MAX_CANDIDATES, REACH_M, INTERCITY_MOVE_M, BADGES, isNightBus, isNightHour, withoutNightBuses, validPoint, movedMeters, movedEnough, duration, clock, headline, legCards, pickIntercity, fromNearestStation, combine, intercityStale, remaining, candidates, summary };
