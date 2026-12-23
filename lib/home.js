'use strict';
// "집으로" 모드의 계산과 판단. AI 없이 코드만 한다.
//   - 지난번에 찾은 곳에서 300m 넘게 움직였을 때만 다시 찾는다
//   - 지금 계획의 남은 시간을 계산하고, 그보다 3분 이상 빠른 길만 후보로 뽑는다 (최대 3개)

const { meters } = require('./live');

const MOVE_M = 300; // 이만큼 넘게 움직여야 다시 찾는다
const MIN_GAIN_MIN = 3; // 이만큼 이상 빨라져야 후보가 된다
const MAX_CANDIDATES = 3;
const IDS = ['A', 'B', 'C'];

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

// 다시 찾아야 하는지: 처음이거나, 300m 넘게 움직였을 때만.
function movedEnough(last, now, minM = MOVE_M) {
  const d = movedMeters(last, now);
  return d === null || d > minM;
}

// 큰 글씨 한 줄: "집까지 42분 · 지하철 1호선 → 버스 55번"
function headline(minutes, route) {
  return `집까지 ${minutes}분 · ${route.label}`;
}

// 구간별 내용 (작은 글씨)
function legLines(route) {
  return route.legs.map((leg) => {
    if (leg.type === 'walk') return `걷기 ${leg.min}분 (${leg.distanceM}m)`;
    const where = leg.from && leg.to ? ` · ${leg.from} → ${leg.to}` : '';
    const stops = leg.stops ? ` (${leg.stops}정거장)` : '';
    return `${leg.line} ${leg.min}분${where}${stops}`;
  });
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
  return { minutes: Math.max(0, plan.route.totalMin - passed), route: plan.route, how: 'elapsed' };
}

// 지금 계획보다 3분 이상 빠른 길을 빠른 순서로 최대 3개 뽑는다.
// 돌려주는 것: { current: { minutes, route, how }, list: [{ id, route, gainMin }] }
function candidates(plan, routes, nowMin, { minGainMin = MIN_GAIN_MIN, max = MAX_CANDIDATES } = {}) {
  const current = remaining(plan, routes, nowMin);
  const list = routes
    .filter((r) => r !== current.route && r.signature !== current.route.signature)
    .map((route) => ({ route, gainMin: current.minutes - route.totalMin }))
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

// AI와 기록에 보내도 되는 내용만 꺼낸다. 좌표와 정류장 이름은 넣지 않는다.
function summary(route, minutes = route.totalMin) {
  return { label: route.label, minutes, transfers: route.transfers, walkM: route.walkM };
}

module.exports = { MOVE_M, MIN_GAIN_MIN, MAX_CANDIDATES, isNightBus, isNightHour, withoutNightBuses, validPoint, movedMeters, movedEnough, headline, legLines, remaining, candidates, summary };
