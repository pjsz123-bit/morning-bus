'use strict';
// 목적지까지 가는 길 시험. 진짜 ODsay와 진짜 AI는 부르지 않는다. 좌표, 길, 검색 결과, 응답은 모두 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const trip = require('../lib/trip');
const tripAgent = require('../lib/trip-agent');
const places = require('../lib/places');
const odsay = require('../lib/odsay');
const agent = require('../lib/agent');
const app = require('../server');

// 혹시라도 진짜 길찾기를 부르면 바로 알 수 있게 막아 둔다.
app.deps.searchRoutes = async () => { throw new Error('시험에서 진짜 길찾기를 부르면 안 됩니다'); };
app.deps.searchStations = async () => { throw new Error('시험에서 진짜 검색을 부르면 안 됩니다'); };
app.deps.searchTrainStations = async () => { throw new Error('시험에서 진짜 기차역 검색을 부르면 안 됩니다'); };

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
// 기록에 좌표나 이름이 없는지 볼 때 쓴다. 기록한 시각(time) 칸은 뺀다: "…:10.034Z" 같은 시각 글자가 좌표 "10.0"으로 잘못 걸리지 않게.
// 화면으로 보낸 답에서 지도 칸(map)을 뺀 나머지. 좌표는 map 칸에만 있어야 한다.
const outsideMap = (view) => { const { map, ...rest } = view; return JSON.stringify(rest); };
const logText = (file) => readLog(file).map(({ time, ...rest }) => JSON.stringify(rest)).join('\n');

// 가짜 길 하나. sig 가 같으면 같은 길이다.
const route = (label, totalMin, transfers = 0, walkM = 300) => ({
  label, totalMin, transfers, walkM, signature: `sig:${label}`,
  legs: [{ type: 'walk', min: 3, distanceM: walkM, line: '', lanes: [], from: '', to: '', stops: null },
    { type: 'bus', min: totalMin - 3, distanceM: 4000, line: label, lanes: [label], from: '비밀정류장', to: '우리집앞', stops: 5 }],
});

// ── 50m 기준 ──

test('지난번에 찾은 곳에서 50m 넘게 움직였을 때만 다시 찾는다', () => {
  const start = { lat: 10.0, lng: 20.0 };
  const north = (m) => ({ lat: 10.0 + m / 111195, lng: 20.0 }); // 북쪽으로 m 미터
  assert.equal(trip.movedEnough(null, start), true); // 처음
  assert.equal(trip.MOVE_M, 50); // 값은 lib/trip.js 한 곳에 있다
  assert.equal(trip.movedEnough(start, north(49)), false);
  assert.equal(trip.movedEnough(start, north(51)), true);
  assert.equal(Math.round(trip.movedMeters(start, north(200))), 200);
});

test('이상한 좌표는 받지 않는다', () => {
  assert.equal(trip.validPoint({ lat: 10, lng: 20 }), true);
  for (const bad of [null, {}, { lat: '10', lng: 20 }, { lat: 91, lng: 20 }, { lat: 10, lng: 181 }, { lat: NaN, lng: 20 }, { lat: 0, lng: 0 }]) {
    assert.equal(trip.validPoint(bad), false);
  }
});

// ── 3분 기준 ──

test('지금 계획보다 3분 이상 빠른 길만, 빠른 순서로 최대 3개 뽑는다', () => {
  const plan = { route: route('버스 1번', 40), setAtMin: 0 };
  const routes = [route('버스 1번', 30), route('버스 2번', 28), route('버스 3번', 27), route('버스 4번', 20), route('버스 5번', 25), route('버스 6번', 26), route('버스 7번', 35)];
  const { current, list } = trip.candidates(plan, routes, 10);
  assert.equal(current.minutes, 30); // 같은 길이 다시 찾은 결과에 있으면 그 시간을 쓴다
  assert.equal(current.how, 'found');
  // 28분은 2분만 빨라서 빠진다. 27분(3분 빠름)은 들어가지만 네 번째라서 잘린다.
  assert.deepStrictEqual(list.map((c) => [c.id, c.route.totalMin, c.gainMin]), [['A', 20, 10], ['B', 25, 5], ['C', 26, 4]]);

  const edge = trip.candidates(plan, [route('버스 1번', 30), route('버스 2번', 28), route('버스 3번', 27)], 10);
  assert.deepStrictEqual(edge.list.map((c) => c.route.label), ['버스 3번']);
  assert.deepStrictEqual(trip.candidates(plan, [route('버스 1번', 30), route('버스 2번', 28)], 10).list, []);
});

test('지금 계획이 다시 찾은 결과에 없으면 "처음 시간 - 지난 시간"으로 견준다', () => {
  const plan = { route: route('버스 1번', 40), setAtMin: 100 };
  const { current, list } = trip.candidates(plan, [route('버스 2번', 28), route('버스 3번', 26)], 110); // 10분 지남 → 30분 남음
  assert.equal(current.minutes, 30);
  assert.equal(current.how, 'elapsed');
  assert.deepStrictEqual(list.map((c) => [c.route.label, c.gainMin]), [['버스 3번', 4]]);
});

test('이미 한 구간을 탄 뒤에는 남은 구간만 있는 길도 같은 길로 본다', () => {
  const full = { ...route('지하철 → 버스', 40), signature: 'subway:1>bus:55' };
  const rest = { ...route('버스 55번', 12), signature: 'bus:55' };
  const { current, list } = trip.candidates({ route: full, setAtMin: 0 }, [rest, route('버스 9번', 10)], 25);
  assert.equal(current.minutes, 12);
  assert.deepStrictEqual(list, []); // 10분은 2분만 빠르다
});

// ── 심야버스 ──

test('밤 11시~새벽 4시 밖에서는 심야버스를 타야만 하는 길을 뺀다', () => {
  const busLeg = (...lanes) => ({ type: 'bus', lanes });
  const routes = [
    { label: '심야', legs: [busLeg('반딧불이01(심야)')] },
    { label: 'N버스', legs: [{ type: 'walk', lanes: [] }, busLeg('N75')] },
    { label: '낮 버스', legs: [busLeg('402')] },
    { label: '지하철 → 심야', legs: [{ type: 'subway', lanes: ['가상 1호선'] }, busLeg('N13')] },
    { label: '심야 말고 다른 버스도 있는 구간', legs: [busLeg('N75', '740')] },
    { label: 'N으로 시작하지만 심야가 아닌 이름', legs: [busLeg('NA마을')] },
  ];
  const day = trip.withoutNightBuses(routes, 18);
  assert.equal(day.dropped, 3);
  assert.deepStrictEqual(day.routes.map((r) => r.label), ['낮 버스', '심야 말고 다른 버스도 있는 구간', 'N으로 시작하지만 심야가 아닌 이름']);
  for (const hour of [23, 0, 3]) assert.equal(trip.withoutNightBuses(routes, hour).dropped, 0);
  for (const hour of [4, 12, 22]) assert.equal(trip.withoutNightBuses(routes, hour).dropped, 3);
});

// ── 위치 오차 ──

test('위치 오차(accuracy)보다 작은 움직임은 이동으로 치지 않는다', () => {
  const start = { lat: 10.0, lng: 20.0 };
  const north = (m) => ({ lat: 10.0 + m / 111195, lng: 20.0 });
  assert.equal(trip.movedEnough(start, north(70), trip.MOVE_M, 80), false); // 50m는 넘었지만 오차 80m보다 작다
  assert.equal(trip.movedEnough(start, north(70), trip.MOVE_M, 10), true);
  assert.equal(trip.movedEnough(start, north(30), trip.MOVE_M, 5), false); // 오차가 작아도 50m는 넘어야 한다
  assert.equal(trip.movedEnough(null, start, trip.MOVE_M, 500), true); // 처음에는 오차가 커도 찾는다
  for (const bad of [undefined, null, NaN, -5, 'x']) assert.equal(trip.movedEnough(start, north(70), trip.MOVE_M, bad), true); // 오차를 모르면 거리만 본다
});

// ── 막차 ──

const leg = (type, min, lanes = []) => ({ type, min, distanceM: 1000, line: lanes[0] || type, lanes, from: '', to: '', stops: 3 });
const legsRoute = (label, legs) => ({ label, totalMin: legs.reduce((sum, l) => sum + l.min, 0), transfers: 0, walkM: 0, signature: `sig:${label}`, legs });
const at = (h, m) => h * 60 + m;

test('막차: 기준 시각은 밤 11시 30분 ~ 새벽 5시 30분이고 설정 한 곳에 있다', () => {
  assert.deepStrictEqual([trip.LAST_RIDE.fromMin, trip.LAST_RIDE.toMin], [at(23, 30), at(5, 30)]);
  for (const t of [at(23, 30), at(23, 59), 0, at(1, 10), at(5, 29), at(24, 10)]) assert.equal(trip.isLastRideTime(t), true, String(t));
  for (const t of [at(23, 29), at(5, 30), at(12, 0), at(18, 0)]) assert.equal(trip.isLastRideTime(t), false, String(t));
});

test('막차: 구간마다 타는 시각(출발 시각 + 앞 구간까지의 분)으로 판단하고, 표시가 붙은 길은 뒤로 보낸다', () => {
  const routes = [
    legsRoute('버스 → 지하철 → 전철', [leg('walk', 3), leg('bus', 14, ['7']), leg('subway', 34, ['가상 1호선']), leg('subway', 44, ['가상선'])]),
    legsRoute('버스만', [leg('walk', 3), leg('bus', 120, ['8'])]),
    legsRoute('심야버스', [leg('walk', 15), leg('bus', 100, ['N75'])]),
    legsRoute('걷기만', [leg('walk', 200)]),
    legsRoute('기차', [leg('walk', 20), leg('train', 60, ['무궁화|가>나'])]),
    legsRoute('고속버스', [leg('walk', 20), leg('expressbus', 60, ['고속버스|가>나'])]),
  ];
  const before = JSON.stringify(routes);
  const marked = trip.markLastRides(routes, at(23, 20)); // 밤 11시 20분에 출발
  assert.equal(JSON.stringify(routes), before); // 받은 길은 고치지 않는다
  // 표시가 없는 길이 앞에(받은 순서 그대로), 표시가 붙은 길이 뒤에 온다.
  assert.deepStrictEqual(marked.map((r) => [r.label, r.ended]), [
    ['버스만', false], // 23:23에 탄다
    ['심야버스', false], // 23:35에 타지만 심야버스는 밤에 다닌다
    ['걷기만', false],
    ['고속버스', false], // 지하철·기차·일반 버스만 본다
    ['버스 → 지하철 → 전철', true],
    ['기차', true], // 23:40에 탄다
  ]);
  // 버스는 23:23(괜찮음), 지하철은 23:37, 다음 전철은 0:11에 탄다.
  assert.deepStrictEqual(marked[4].legs.map((l) => l.ended), [false, false, true, true]);
  assert.deepStrictEqual(trip.legCards(marked[4]).map((c) => c.flag), [undefined, undefined, '막차가 끊겼을 수 있음', '막차가 끊겼을 수 있음']);
  // 저녁 6시에 출발하면 아무 길에도 붙지 않고 순서도 그대로다.
  const evening = trip.markLastRides(routes, at(18, 0));
  assert.deepStrictEqual(evening.map((r) => [r.label, r.ended]), routes.map((r) => [r.label, false]));
  // 일반 버스도 새벽에는 붙는다.
  assert.equal(trip.markLastRides([routes[1]], at(2, 0))[0].ended, true);
});

test('막차: 표시가 붙은 길은 아무리 빨라도 후보(Agent에게 가는 길)에 넣지 않는다', () => {
  const marked = trip.markLastRides([
    legsRoute('버스 8번', [leg('bus', 120, ['8'])]),
    legsRoute('지하철', [leg('walk', 15), leg('subway', 45, ['가상 1호선'])]),
    legsRoute('버스 9번', [leg('bus', 100, ['9'])]),
  ], at(23, 20));
  const [safe, fastButEnded, fasterSafe] = ['버스 8번', '지하철', '버스 9번'].map((label) => marked.find((r) => r.label === label));
  assert.deepStrictEqual([safe.label, fastButEnded.label, fastButEnded.ended, fasterSafe.label], ['버스 8번', '지하철', true, '버스 9번']);
  const found = trip.candidates({ route: safe, setAtMin: 0 }, [safe, fastButEnded, fasterSafe], 0);
  assert.deepStrictEqual(found.list.map((c) => [c.route.label, c.gainMin]), [['버스 9번', 20]]);
});

// ── Agent: AI가 고르고, 코드가 검사한다 ──

const current = { minutes: 32, route: route('지하철 1호선 → 버스 55번', 32, 1, 500) };
const list = [
  { id: 'A', route: route('버스 900번', 25, 0, 300), gainMin: 7 },
  { id: 'B', route: route('버스 12번 → 지하철 2호선 → 버스 3번', 28, 2, 750), gainMin: 4 },
];
const answer = (output) => async () => ({ ok: true, output });
const tmpLog = () => path.join(tmpDir(), 'agent.jsonl');

test('AI가 후보 하나를 고르면 그 길을 이유와 함께 제안한다', async () => {
  const logFile = tmpLog();
  const result = await tripAgent.run({ current, list, mode: 'trip-replay' }, {
    askAi: answer({ choice: 'B', reason: '4분 빨라서', rejected: [{ id: 'A', reason: '정류장이 멀어서' }, { id: 'B', reason: '고른 길인데 잘못 적음' }] }), logFile,
  });
  assert.equal(result.failure, null);
  assert.equal(result.keep, null);
  assert.equal(result.proposal.byAi, true);
  assert.equal(result.proposal.candidate.route.label, '버스 12번 → 지하철 2호선 → 버스 3번');
  assert.deepStrictEqual(result.proposal.rejected, [{ id: 'A', label: '버스 900번', reason: '정류장이 멀어서' }]);
  const log = readLog(logFile);
  assert.equal(log.length, 1);
  assert.equal(log[0].choice, 'B');
  assert.equal(log[0].candidates.length, 2);
});

test('AI가 "그대로 가기"를 권하면 제안이 없다', async () => {
  const result = await tripAgent.run({ current, list }, {
    askAi: answer({ choice: '그대로 가기', reason: '4분 빨라지지만 두 번 더 갈아타야 해서', rejected: [{ id: 'A', reason: '걷는 거리가 늘어서' }] }), logFile: tmpLog(),
  });
  assert.equal(result.proposal, null);
  assert.equal(result.failure, null);
  assert.equal(result.keep.reason, '4분 빨라지지만 두 번 더 갈아타야 해서');
  assert.equal(result.keep.rejected[0].label, '버스 900번');
});

test('AI가 후보에 없는 길을 고르거나 실패하면, 가장 빠른 후보를 "AI 제안 없음"으로 돌려준다', async () => {
  const outside = await tripAgent.run({ current, list }, { askAi: answer({ choice: 'C', reason: '더 빨라 보여서' }), logFile: tmpLog() });
  assert.equal(outside.proposal.byAi, false);
  assert.equal(outside.proposal.id, 'A'); // 가장 빠른 후보
  assert.match(outside.failure, /후보에 없는 길/);

  const failed = await tripAgent.run({ current, list }, { askAi: async () => ({ ok: false, reason: 'AI가 오류를 돌려주었습니다' }), logFile: tmpLog() });
  assert.equal(failed.proposal.byAi, false);
  assert.equal(failed.proposal.id, 'A');

  const thrown = await tripAgent.run({ current, list }, { askAi: async () => { throw new Error('x'); }, logFile: tmpLog() });
  assert.equal(thrown.proposal.byAi, false);

  let timer;
  const never = () => new Promise((resolve) => { timer = setTimeout(resolve, 5000); });
  const slow = await tripAgent.run({ current, list }, { askAi: never, logFile: tmpLog(), timeoutMs: 50 });
  clearTimeout(timer);
  assert.equal(slow.proposal.byAi, false);
  assert.match(slow.failure, /안에 끝나지 않았습니다/);
});

test('AI에게는 고를 수 있는 것만 알려 주고, 좌표와 정류장 이름은 보내지 않는다', async () => {
  const calls = [];
  const logFile = tmpLog();
  await tripAgent.run({ current, list }, { askAi: async (request) => { calls.push(request); return { ok: true, output: { choice: 'A', reason: '가장 빨라서' } }; }, logFile });
  assert.equal(calls.length, 1);
  assert.deepStrictEqual(calls[0].schema.properties.choice.enum, ['A', 'B', '그대로 가기']);
  const sent = calls[0].prompt + calls[0].systemPrompt + fs.readFileSync(logFile, 'utf8');
  assert.ok(!sent.includes('비밀정류장') && !sent.includes('우리집앞'));
  assert.ok(!/\blat\b|\blng\b/.test(sent));
  assert.match(calls[0].prompt, /"빨라지는 시간\(분\)": 7/);
  assert.match(calls[0].prompt, /"환승 횟수": 2/);
  assert.match(calls[0].prompt, /"걷는 거리\(m\)": 750/);
});

// ── 실시간 등교 모드: Agent를 너무 자주 돌리지 않기 ──

test('같은 버스에는 한 번만, 한 번 돈 뒤 5분 안에는 다시 돌지 않는다', () => {
  const t0 = 1000000;
  const min = 60000;
  const history = [{ routeNo: '101', busAtMin: 520, atMs: t0 }];
  assert.equal(agent.shouldStart([], { routeNo: '101', busAtMin: 520 }, t0).ok, true);
  // 같은 버스(도착 시각이 조금 달라져도)는 시간이 지나도 다시 돌지 않는다.
  assert.deepStrictEqual(agent.shouldStart(history, { routeNo: '101', busAtMin: 526 }, t0 + 30 * min).why, 'same');
  // 다른 버스여도 5분 안에는 돌지 않는다.
  assert.equal(agent.shouldStart(history, { routeNo: '202', busAtMin: 530 }, t0 + 4 * min).why, 'cooldown');
  assert.equal(agent.shouldStart(history, { routeNo: '202', busAtMin: 530 }, t0 + 5 * min).ok, true);
  // 같은 번호라도 한참 뒤에 오는 차는 다른 버스다.
  assert.equal(agent.shouldStart(history, { routeNo: '101', busAtMin: 550 }, t0 + 6 * min).ok, true);
});

// ── 서버를 거친 시험 ──

const HEAD = { first: '가상마을역까지 42분 · 지하철 가상 1호선 → 버스 55번', third: '가상마을역까지 32분 · 지하철 가상 1호선 → 버스 55번', fourth: '가상마을역까지 24분 · 지하철 가상 1호선 → 버스 55번' };
// 예전 시험과 견주기 쉽게, 카드의 큰 글씨와 노선을 한 줄(headline)로 붙여 둔다.
const flat = (view) => (view && view.card ? { ...view, headline: `${view.card.headline} · ${view.card.summary.split(' · 환승')[0]}`, legs: view.card.legs } : view);

test('서버', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const base = `http://${app.HOST}:${app.server.address().port}`;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  let aiCalls = [];
  let clock = Date.parse('2026-12-23T18:00:00+09:00');
  const post = async (url, body = {}) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: flat(await res.json()) };
  };
  // 재생은 검색해서 목적지를 골라야 시작한다. 아직 목적지가 없으면 먼저 검색하고 첫 결과를 고른다.
  const get = async (mode = 'trip-replay') => {
    if (mode === 'trip-replay' && !app.state.trip.replay.dest) {
      await post('/api/trip/search', { mode, q: '아무거나' });
      await post('/api/trip/choose', { mode, id: 0 });
    }
    return flat(await (await fetch(`${base}/api/trip/state?mode=${mode}`)).json());
  };
  // 처음 상태로 돌리고, 가짜 AI 응답과 새 임시 폴더를 끼운다.
  const reset = (outputs = []) => {
    const dir = tmpDir();
    app.resetTrip('replay');
    app.resetTrip('live');
    app.state.agent.live = null;
    app.state.liveAgentHistory = [];
    app.deps.outputDir = dir;
    app.deps.placesFile = path.join(dir, 'places.json');
    app.deps.rulesFile = path.join(dir, 'my-rules.json'); // 실제 규칙 파일을 건드리지 않는다
    app.deps.homeFile = path.join(dir, 'home.json');
    app.deps.now = () => clock;
    aiCalls = [];
    app.deps.askAi = async (request) => {
      const output = outputs[Math.min(aiCalls.length, outputs.length - 1)];
      aiCalls.push(request);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return output ? { ok: true, output } : { ok: false, reason: 'AI가 답하지 못했습니다' };
    };
  };
  const next = async () => (await post('/api/trip/replay/next', { mode: 'trip-replay' })).body;
  const waitDone = async (mode = 'trip-replay') => {
    for (let i = 0; i < 200; i++) {
      const view = await get(mode);
      if (view.agent && view.agent.status === 'done') return view;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Agent가 끝나지 않았습니다');
  };
  const approvals = () => readLog(path.join(app.deps.outputDir, 'approvals.jsonl'));
  const KEEP = { choice: '그대로 가기', reason: '4분 빨라지지만 한 번 더 갈아타야 해서', rejected: [{ id: 'A', reason: '환승이 늘어서' }] };
  const PICK_A = { choice: 'A', reason: '갈아타지 않고 7분 빨라서', rejected: [{ id: 'B', reason: '두 번 갈아타야 해서' }] };

  await t.test('재생: 처음에는 가장 빠른 길을 보여 주고, 50m를 넘지 않으면 다시 찾지 않는다', async () => {
    reset();
    const first = await get();
    assert.equal(first.headline, HEAD.first);
    assert.equal(first.card.caveat, '예상');
    assert.equal(first.card.arrive, '18:42 도착 예상');
    assert.equal(first.legs.length, 5);
    assert.equal(first.agent, undefined);
    assert.equal((await get()).headline, HEAD.first); // 다시 불러도 그대로

    const second = await next(); // 30m 걸어감
    assert.equal(second.headline, HEAD.first); // 다시 찾지 않아서 그대로
    assert.match(second.notes.join(' '), /30m 움직였습니다. 50m를 넘지 않아 다시 찾지 않았습니다/);
    assert.equal(second.agent, undefined);
    assert.equal(aiCalls.length, 0);
  });

  await t.test('재생: 조금 더 빠르지만 더 많이 갈아타는 길 → AI가 "그대로 가기"를 권하면 바꾸자는 제안이 없다', async () => {
    reset([KEEP]);
    await get();
    await next();
    const third = await next();
    assert.equal(third.headline, HEAD.third);
    assert.equal(third.agent.status, 'running');
    // 후보는 4분 빠른 길 하나뿐이다. 2분 빠른 700번은 후보가 아니다.
    assert.deepStrictEqual(third.agent.candidates.map((c) => [c.label, c.minutes, c.gainMin, c.transfers]), [['버스 12번 → 지하철 가상 2호선 → 버스 3번', 28, 4, 2]]);
    const done = await waitDone();
    await Promise.all([get(), get(), get()]);
    assert.equal(aiCalls.length, 1); // 여러 번 불러도 Agent는 한 번만 돈다
    assert.equal(done.agent.proposal, null);
    assert.equal(done.agent.keep.reason, KEEP.reason);
    assert.equal(done.headline, HEAD.third);
    // 제안이 없으니 승인할 것도 없다.
    assert.equal((await post('/api/decision', { mode: 'trip-replay', proposalId: done.agent.id, decision: 'approved' })).status, 404);
    assert.equal((await get()).headline, HEAD.third);
  });

  // 네 번째 상황(급행버스가 생김)까지 가서 Agent가 끝나기를 기다린다.
  const untilFourth = async () => {
    await get();
    await next();
    await next();
    await waitDone();
    const fourth = await next();
    assert.equal(fourth.headline, HEAD.fourth);
    return waitDone();
  };

  await t.test('재생: 승인하면 계획이 새 길로 바뀐다', async () => {
    reset([KEEP, PICK_A]);
    const view = await untilFourth();
    assert.deepStrictEqual(view.agent.candidates.map((c) => [c.id, c.minutes, c.gainMin]), [['A', 17, 7], ['B', 21, 3]]);
    assert.equal(view.agent.proposal.byAi, true);
    assert.equal(view.agent.proposal.label, '버스 900번');
    assert.equal(view.agent.proposal.rejected[0].label, '버스 12번 → 지하철 가상 2호선 → 버스 3번');
    assert.equal(view.headline, HEAD.fourth); // 제안만으로는 바뀌지 않는다

    const res = await post('/api/decision', { mode: 'trip-replay', proposalId: view.agent.id, decision: 'approved' });
    assert.equal(res.status, 200);
    const after = await get();
    assert.equal(after.headline, '가상마을역까지 17분 · 버스 900번');
    assert.equal(after.agent.decision, 'approved');
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['decision', 'changed']);
    assert.equal((await post('/api/decision', { mode: 'trip-replay', proposalId: view.agent.id, decision: 'rejected' })).status, 409);
    // 기록에는 노선, 시간, 환승, 걷는 거리만 남는다. 좌표와 정류장 이름은 없다.
    const logs = logText(path.join(app.deps.outputDir, 'approvals.jsonl')) + logText(path.join(app.deps.outputDir, 'agent.jsonl'));
    assert.ok(!/lat|lng|10\.0|20\.0|가상터미널|가상마을/.test(logs));
    for (const call of aiCalls) assert.ok(!/lat|lng|10\.0|20\.0|가상터미널|가상마을/.test(call.prompt));
  });

  await t.test('재생: 거절하면 계획이 그대로이고, 거절한 뒤 바꾸려는 요청도 거절한다', async () => {
    reset([KEEP, PICK_A]);
    const view = await untilFourth();
    assert.equal((await post('/api/decision', { mode: 'trip-replay', proposalId: view.agent.id, decision: 'rejected' })).status, 200);
    const after = await get();
    assert.equal(after.headline, HEAD.fourth);
    assert.equal(after.agent.decision, 'rejected');
    assert.equal(aiCalls.length, 2);
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: view.agent.id })).status, 403);
    assert.equal((await get()).headline, HEAD.fourth);
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['decision', 'refused']);
  });

  await t.test('재생: 승인 없이 계획을 바꾸려는 요청은 거절한다', async () => {
    reset([KEEP, PICK_A]);
    const view = await untilFourth();
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: view.agent.id })).status, 403);
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: 'made-up' })).status, 403);
    assert.equal((await get()).headline, HEAD.fourth);
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['refused', 'refused']);
  });

  await t.test('재생: AI가 실패하면 가장 빠른 후보를 "AI 제안 없음"으로 보여 주고, 이때도 승인해야 바뀐다', async () => {
    reset([KEEP, null]);
    const view = await untilFourth();
    assert.equal(view.agent.proposal.byAi, false);
    assert.equal(view.agent.proposal.label, '버스 900번');
    assert.equal(view.headline, HEAD.fourth);
    await post('/api/decision', { mode: 'trip-replay', proposalId: view.agent.id, decision: 'approved' });
    assert.equal((await get()).headline, '가상마을역까지 17분 · 버스 900번');
  });

  // ── 실시간 (가짜 길찾기) ──

  const HOME = { lat: 10.05, lng: 20.05 };
  const at = (m) => ({ lat: 10.0 + m / 111195, lng: 20.0 }); // 출발점에서 북쪽으로 m 미터
  // 가짜 길찾기: 부른 횟수를 세고, 정해 둔 답을 차례로 준다.
  // 집 위치를 저장하고 "집" 바로가기를 눌러 목적지로 삼는다.
  const goHome = async () => {
    await post('/api/trip/home', HOME);
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
  };
  const fakeSearch = (answers) => {
    const calls = [];
    app.deps.searchRoutes = async (query) => {
      const a = answers[Math.min(calls.length, answers.length - 1)];
      calls.push(query);
      if (a instanceof Error) throw a;
      return { routes: a, source: 'api', usage: { count: calls.length, limit: 25 } };
    };
    return calls;
  };

  await t.test('실시간: 집 위치가 없으면 길을 찾지 않고, 저장하면 임시 폴더의 파일에만 남는다', async () => {
    reset();
    const calls = fakeSearch([[route('버스 1번', 40)]]);
    const before = await post('/api/trip/position', at(0));
    assert.equal(before.body.shortcuts.home, false);
    assert.equal((await post('/api/trip/shortcut', { mode: 'trip', which: 'home' })).status, 404);
    assert.equal(calls.length, 0); // 목적지가 없으면 길을 찾지 않는다
    assert.equal((await post('/api/trip/home', { lat: 'x', lng: 1 })).status, 400);
    assert.equal((await post('/api/trip/home', HOME)).status, 200);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(app.deps.placesFile, 'utf8')), { home: HOME, recent: [] });
    assert.equal((await post('/api/trip/shortcut', { mode: 'trip', which: 'home' })).body.shortcuts.home, true);
    const after = await post('/api/trip/position', at(0));
    assert.equal(after.body.headline, '집까지 40분 · 버스 1번');
    assert.deepStrictEqual(calls[0], { from: at(0), to: HOME });
    // 좌표는 지도에 그릴 map 칸에만 보낸다. 그 밖의 칸에는 없다.
    assert.deepStrictEqual(after.body.map.dest, [HOME.lat, HOME.lng]);
    assert.ok(!outsideMap(after.body).includes('10.05'));
    assert.equal((await post('/api/trip/position', { lat: 999, lng: 0 })).status, 400);
  });

  await t.test('실시간: 50m 넘게 움직였을 때만 다시 찾고, 3분 이상 빠른 길이 있을 때만 Agent가 돈다', async () => {
    reset([{ choice: 'A', reason: '갈아타지 않고 더 빨라서' }]);
    const calls = fakeSearch([
      [route('버스 1번', 40), route('버스 2번', 45)],
      [route('버스 1번', 36), route('버스 2번', 34)], // 2분만 빠름
      [route('버스 1번', 30), route('버스 2번', 26)], // 4분 빠름
    ]);
    await goHome();
    assert.equal((await post('/api/trip/position', at(0))).body.headline, '집까지 40분 · 버스 1번');
    await Promise.all([post('/api/trip/position', at(20)), post('/api/trip/position', at(40)), post('/api/trip/position', at(49))]);
    assert.equal(calls.length, 1); // 50m를 넘지 않았다

    const moved = await post('/api/trip/position', at(320));
    assert.equal(calls.length, 2);
    assert.equal(moved.body.headline, '집까지 36분 · 버스 1번');
    assert.equal(moved.body.agent, undefined); // 2분 빠른 길로는 Agent가 시작하지 않는다
    assert.equal(aiCalls.length, 0);

    await post('/api/trip/position', at(360)); // 지난번(320m)에서 40m
    assert.equal(calls.length, 2);
    const far = await post('/api/trip/position', at(700));
    assert.equal(calls.length, 3);
    assert.equal(far.body.headline, '집까지 30분 · 버스 1번');
    assert.equal(far.body.agent.candidates[0].gainMin, 4);
    const done = await waitDone('trip');
    assert.equal(done.agent.proposal.label, '버스 2번');
    assert.equal(done.headline, '집까지 30분 · 버스 1번'); // 승인 전에는 그대로
    assert.equal((await post('/api/plan/change', { mode: 'trip', proposalId: done.agent.id })).status, 403);
    await post('/api/decision', { mode: 'trip', proposalId: done.agent.id, decision: 'approved' });
    assert.equal((await get('trip')).headline, '집까지 26분 · 버스 2번');
    assert.equal(aiCalls.length, 1);
  });

  await t.test('실시간: API 오류는 쉬운 말로 알리고, 보던 계획은 그대로 두며, 바로 다시 부르지 않는다', async () => {
    reset();
    const calls = fakeSearch([[route('버스 1번', 40)], new odsay.OdsayError('api', '길찾기 API가 오류를 알렸습니다. (500 서버 내부 오류)'), [route('버스 1번', 30)]]);
    await goHome();
    await post('/api/trip/position', at(0));
    const failed = await post('/api/trip/position', at(400));
    assert.equal(failed.body.message.kind, 'error');
    assert.match(failed.body.message.text, /오류를 알렸습니다.*5분 뒤에 다시 찾습니다/);
    assert.equal(failed.body.headline, '집까지 40분 · 버스 1번');
    await post('/api/trip/position', at(800));
    assert.equal(calls.length, 2); // 5분 안에는 다시 부르지 않는다
    clock += 5 * 60 * 1000;
    const again = await post('/api/trip/position', at(800));
    assert.equal(calls.length, 3);
    assert.equal(again.body.message, undefined);
    assert.equal(again.body.headline, '집까지 30분 · 버스 1번');
  });

  await t.test('실시간: 저녁에는 심야버스 길을 빼고, 뺐다고 작게 알린다. 밤 11시 뒤에는 빼지 않는다', async () => {
    const night = (label, totalMin) => ({ ...route(label, totalMin), legs: [{ type: 'bus', min: totalMin, distanceM: 4000, line: label, lanes: ['N75'], from: '', to: '', stops: 5 }] });
    const answers = [[night('버스 N75번', 30), night('버스 N13번', 31), route('버스 1번', 40)]];
    reset();
    clock = Date.parse('2026-12-23T18:30:00+09:00');
    fakeSearch(answers);
    await goHome();
    const evening = await post('/api/trip/position', at(0));
    assert.equal(evening.body.headline, '집까지 40분 · 버스 1번');
    assert.ok(evening.body.notes.includes('심야버스 길 2개는 뺐습니다'));

    reset();
    clock = Date.parse('2026-12-23T23:30:00+09:00');
    fakeSearch(answers);
    await goHome();
    const late = await post('/api/trip/position', at(0));
    assert.equal(late.body.headline, '집까지 30분 · 버스 N75번');
    assert.ok(!late.body.notes.join(' ').includes('심야버스'));
    clock = Date.parse('2026-12-23T19:00:00+09:00');
  });

  await t.test('실시간: 길찾기 사이에 3분을 쉬는 동안에는 오류 없이 보던 계획을 그대로 보여 준다', async () => {
    reset();
    const calls = fakeSearch([[route('버스 1번', 40)], new odsay.OdsayError('wait', '방금 길을 찾아서 2분쯤 뒤에 다시 찾습니다.'), [route('버스 1번', 33)]]);
    await goHome();
    await post('/api/trip/position', at(0));
    const jumped = await post('/api/trip/position', at(900)); // 와이파이 위치가 튄 경우
    assert.equal(jumped.body.message, undefined);
    assert.equal(jumped.body.headline, '집까지 40분 · 버스 1번');
    assert.match(jumped.body.notes.join(' '), /2분쯤 뒤에 다시 찾습니다.*3분을 쉽니다/);
    const later = await post('/api/trip/position', at(900)); // 쉬는 시간이 지나면 다시 찾는다
    assert.equal(calls.length, 3);
    assert.equal(later.body.headline, '집까지 33분 · 버스 1번');
    assert.ok(!later.body.notes.join(' ').includes('3분을 쉽니다'));
  });

  await t.test('실시간: 하루 한도를 넘으면 멈췄다고 화면에 알린다', async () => {
    reset();
    fakeSearch([[route('버스 1번', 40)], new odsay.OdsayError('limit', '오늘 길찾기를 25번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.')]);
    await goHome();
    await post('/api/trip/position', at(0));
    const stopped = await post('/api/trip/position', at(400));
    assert.equal(stopped.body.message.kind, 'error');
    assert.match(stopped.body.message.text, /25번 써서 멈췄습니다/);
    assert.equal(stopped.body.headline, '집까지 40분 · 버스 1번');
  });

  await t.test('실시간: 목적지에서 700m 안이면 오류가 아니라 근처라고 알린다', async () => {
    reset();
    fakeSearch([new odsay.OdsayError('near', '목적지에서 700m 안에 있습니다. 걸어가면 됩니다.')]);
    await goHome();
    const near = await post('/api/trip/position', at(0));
    assert.equal(near.body.message.kind, 'empty');
    assert.equal(near.body.headline, undefined);
  });

  await t.test('실시간: 길이 없으면 "길을 찾지 못했습니다"라고 알리고, 제자리에서는 다시 부르지 않으며, 더 움직이면 다시 찾는다', async () => {
    reset();
    const calls = fakeSearch([new odsay.OdsayError('none', '여기서 목적지까지 가는 대중교통 길을 찾지 못했습니다.'), [route('버스 1번', 40)]]);
    await goHome();
    const none = await post('/api/trip/position', at(0));
    assert.equal(none.body.message.kind, 'error');
    assert.equal(none.body.message.text, '여기서 목적지까지 가는 대중교통 길을 찾지 못했습니다.'); // API 오류와 달리 "5분 뒤에 다시"가 붙지 않는다
    assert.equal(none.body.card, undefined);
    await post('/api/trip/position', at(30));
    assert.equal(calls.length, 1); // 50m를 넘지 않으면 한도를 쓰지 않는다
    const moved = await post('/api/trip/position', at(400));
    assert.equal(calls.length, 2);
    assert.deepStrictEqual([moved.body.headline, moved.body.message], ['집까지 40분 · 버스 1번', undefined]);
  });

  await t.test('실시간(막차): 밤늦게는 막차가 끊겼을 수 있는 길을 뒤로 보내고, 그 길뿐이면 도착 시각 대신 안내를 보여 준다. Agent에게도 권하지 않는다', async () => {
    const rail = (totalMin) => ({ ...route('버스 7번 → 지하철 가상 1호선 → 가상선', totalMin, 2), legs: [
      { type: 'walk', min: 3, distanceM: 200, line: '', lanes: [], from: '', to: '', stops: null },
      { type: 'bus', min: 14, distanceM: 2700, line: '버스 7번', lanes: ['7'], from: '', to: '', stops: 5 },
      { type: 'subway', min: 34, distanceM: 21000, line: '지하철 가상 1호선', lanes: ['가상 1호선'], from: '', to: '', stops: 20 },
      { type: 'subway', min: totalMin - 51, distanceM: 46000, line: '지하철 가상선', lanes: ['가상선'], from: '', to: '', stops: 9 },
    ] });
    // 밤 11시 20분. 전철 길이 20분 빠르지만 지하철을 23:37에 타야 한다. 버스 길은 23:23에 탄다.
    reset([{ choice: 'A', reason: '더 빨라서' }]);
    clock = Date.parse('2026-12-23T23:20:00+09:00');
    const calls = fakeSearch([[rail(110), route('버스 1번', 130)], [rail(100), route('버스 1번', 128)]]);
    await goHome();
    const first = (await post('/api/trip/position', at(0))).body;
    assert.equal(first.headline, '집까지 2시간 10분 · 버스 1번'); // 더 빠른 전철 길이 아니라 버스 길
    assert.deepStrictEqual([first.card.arrive, first.card.warning], ['1:30 도착 예상', '']);
    assert.ok(first.legs.every((l) => l.flag === undefined));
    // 움직여서 다시 찾음: 전철 길이 28분 빠르지만 후보가 아니므로 Agent는 돌지 않는다.
    const moved = (await post('/api/trip/position', at(200))).body;
    assert.equal(calls.length, 2);
    assert.equal(moved.headline, '집까지 2시간 8분 · 버스 1번');
    assert.equal(moved.agent, undefined);
    assert.equal(aiCalls.length, 0);

    // 전철 길뿐이면 그 길을 보여 주되, 도착 시각을 빼고 안내를 보여 준다.
    reset();
    fakeSearch([[rail(110)]]);
    await goHome();
    const only = (await post('/api/trip/position', at(0))).body;
    assert.equal(only.headline, '집까지 1시간 50분 · 버스 7번 → 지하철 가상 1호선 → 가상선');
    assert.deepStrictEqual([only.card.arrive, only.card.warning], ['', '지금은 막차가 끊겼을 수 있어요. 운행 시간을 확인하세요.']);
    assert.deepStrictEqual(only.legs.map((l) => l.flag), [undefined, undefined, '막차가 끊겼을 수 있음', '막차가 끊겼을 수 있음']);

    // 같은 길도 저녁 7시에는 표시가 없고 도착 시각이 나온다.
    reset();
    clock = Date.parse('2026-12-23T19:00:00+09:00');
    fakeSearch([[rail(110)]]);
    await goHome();
    const evening = (await post('/api/trip/position', at(0))).body;
    assert.deepStrictEqual([evening.card.arrive, evening.card.warning], ['20:50 도착 예상', '']);
    assert.ok(evening.legs.every((l) => l.flag === undefined));
  });

  await t.test('실시간(위치 오차): 오차보다 작게 움직였으면 다시 찾지 않고 이유를 알린다. 가만히 있는데 위치가 튀어도 한도를 쓰지 않는다', async () => {
    reset();
    const calls = fakeSearch([[route('버스 1번', 40)]]);
    await goHome();
    await post('/api/trip/position', { ...at(0), accuracy: 10 });
    assert.equal(calls.length, 1);
    // 오차가 80m인 위치가 70m 떨어진 곳으로 튐: 이동으로 치지 않는다.
    const jump = (await post('/api/trip/position', { ...at(70), accuracy: 80 })).body;
    assert.equal(calls.length, 1);
    assert.match(jump.notes.join(' '), /70m 움직인 것으로 나오지만, 위치 오차\(약 80m\)보다 작아서 다시 찾지 않았습니다/);
    // 오차 5m로 30m: 50m를 넘지 않았다.
    const small = (await post('/api/trip/position', { ...at(30), accuracy: 5 })).body;
    assert.equal(calls.length, 1);
    assert.match(small.notes.join(' '), /30m 움직였습니다. 50m를 넘지 않아 다시 찾지 않았습니다/);
    // 오차 10m로 70m: 진짜로 움직였다.
    await post('/api/trip/position', { ...at(70), accuracy: 10 });
    assert.equal(calls.length, 2);
    // 오차 값이 이상하면 거리만 본다.
    await post('/api/trip/position', { ...at(200), accuracy: '많이' });
    assert.equal(calls.length, 3);
  });

  await t.test('실시간: 낮에 심야버스 길만 나오면 그 길을 보여 주지 않고 길이 없다고 알린다', async () => {
    reset();
    clock = Date.parse('2026-12-23T14:00:00+09:00');
    const nightOnly = { ...route('버스 N75번', 30), legs: [{ type: 'bus', min: 30, distanceM: 4000, line: '버스 N75번', lanes: ['N75'], from: '', to: '', stops: 5 }] };
    fakeSearch([[nightOnly]]);
    await goHome();
    const view = await post('/api/trip/position', at(0));
    assert.deepStrictEqual([view.body.message.kind, view.body.message.text], ['error', '지금 다니는 대중교통 길을 찾지 못했습니다.']);
    assert.equal(view.body.card, undefined);
    assert.equal(aiCalls.length, 0);
    clock = Date.parse('2026-12-23T19:00:00+09:00');
  });

  await t.test('실시간 등교: 같은 버스로는 Agent가 한 번만 돌고, 5분 안에는 다른 버스로도 돌지 않는다', async () => {
    reset([{ action: '제안', routeNo: '202', reason: '제시간에 가서' }]);
    const snapshot = agent.replaySnapshot(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'replay.json'), 'utf8')), 1);
    const late = (routeNo, busAtMin) => ({ current: { routeNo, busAtMin, status: '불가' } });
    const ok = { current: { routeNo: '101', busAtMin: 525, status: '가능' } };

    const first = app.syncAgent('live', 'live', late('101', 525), snapshot);
    assert.equal(app.syncAgent('live', 'live', late('101', 526), snapshot), first); // 30초 뒤 같은 버스: 같은 실행
    for (let i = 0; i < 200 && first.status !== 'done'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(aiCalls.length, 1);

    // 버스가 잠깐 괜찮아졌다가 다시 "불가"가 되어도 다시 돌지 않는다.
    assert.equal(app.syncAgent('live', 'live', ok, snapshot), null);
    clock += 20 * 60 * 1000;
    assert.equal(app.syncAgent('live', 'live', late('101', 528), snapshot), null);
    assert.equal(app.state.liveAgentHold, 'same');

    // 다른 버스: 방금 돈 뒤 5분 안이면 돌지 않고, 5분이 지나면 돈다.
    clock -= 20 * 60 * 1000;
    assert.equal(app.syncAgent('live', 'live', late('303', 540), snapshot), null);
    assert.equal(app.state.liveAgentHold, 'cooldown');
    clock += 5 * 60 * 1000;
    const second = app.syncAgent('live', 'live', late('303', 540), snapshot);
    assert.notEqual(second, null);
    for (let i = 0; i < 200 && second.status !== 'done'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(aiCalls.length, 2);
  });
});

// ── 시간 적기, 다른 도시로 가는 길 (코드만) ──

test('시간을 "42분", "1시간 12분", "2시간"으로 적고, 도착 시각은 자정을 넘으면 0시부터 다시 센다', () => {
  assert.deepStrictEqual([42, 72, 120].map(trip.duration), ['42분', '1시간 12분', '2시간']);
  assert.equal(trip.headline('가상역', 72), '가상역까지 1시간 12분');
  assert.equal(trip.clock(9 * 60 + 32), '9:32');
  assert.equal(trip.clock(23 * 60 + 50 + 30), '0:20');
});

// 가짜 기차 길. 역 이름과 좌표는 모두 가상이다.
const P0 = { lat: 10.0, lng: 20.0 }; // 출발점
const CENTRAL = { lat: 10.004, lng: 20.0 }; // 가상중앙역: 출발점에서 약 440m
const SOUTH = { lat: 9.95, lng: 20.0 }; // 가상남부역: 출발점에서 약 5.6km
const DEST = { lat: 12.0, lng: 20.0 };
const FAR_END = { lat: 12.1, lng: 20.0 }; // 목적지에서 약 11km 떨어진 역
const rail = (label, totalMin, startName, startPoint, endPoint = DEST, extra = {}) => ({
  label, totalMin, transfers: 0, walkM: 0, signature: `train:${label}|${startName}`, intercity: true, mixed: false,
  startName, endName: endPoint === DEST ? '나라중앙' : '나라북부', startPoint, endPoint,
  legs: [{ type: 'train', min: totalMin, distanceM: 200000, line: label, lanes: [label], from: startName, to: '나라중앙', stops: null }],
  ...extra,
});

test('다른 도시: 도착역이 목적지에 닿는 길만 쓰고, 갈아타는 길은 뺀다. 닿는 길이 없으면 모두 쓰고 그렇다고 알린다', () => {
  const routes = [rail('KTX', 60, '가상중앙', CENTRAL, FAR_END), rail('무궁화', 170, '가상중앙', CENTRAL), rail('ITX', 150, '가상남부', SOUTH), rail('섞인 길', 100, '가상중앙', CENTRAL, DEST, { mixed: true })];
  const pick = trip.pickIntercity(routes, DEST);
  assert.deepStrictEqual(pick.routes.map((r) => r.label), ['ITX', '무궁화']);
  assert.deepStrictEqual([pick.reaches, pick.droppedFar, pick.droppedMixed], [true, 1, 1]);
  const none = trip.pickIntercity([routes[0]], DEST);
  assert.deepStrictEqual([none.routes.length, none.reaches, none.droppedFar], [1, false, 0]);
});

test('다른 도시: 출발역은 "기차 시간 + 역까지 직선 거리 1km에 3분"이 가장 작은 곳으로 고른다', () => {
  const routes = [rail('ITX', 150, '가상남부', SOUTH), rail('무궁화', 160, '가상중앙', CENTRAL), rail('KTX', 175, '가상중앙', CENTRAL)];
  // 남부역은 10분 빠르지만 5.6km(약 17분) 떨어져 있어서 가까운 중앙역을 고른다.
  assert.deepStrictEqual(trip.fromNearestStation(routes, P0).map((r) => r.label), ['무궁화', 'KTX']);
  assert.deepStrictEqual(trip.fromNearestStation(routes, SOUTH).map((r) => r.label), ['ITX']);
});

test('다른 도시: 출발역까지 가는 길과 기차 구간을 합친다. 이미 역에 있으면 기차 구간만 남는다', () => {
  const head = route('버스 1번', 12, 0, 200);
  const joined = trip.combine(head, rail('무궁화', 160, '가상중앙', CENTRAL));
  assert.deepStrictEqual([joined.label, joined.totalMin, joined.transfers, joined.walkM, joined.legs.length], ['버스 1번 → 무궁화', 172, 1, 200, 3]);
  assert.equal(joined.intercity, true);
  const alone = trip.combine(null, rail('무궁화', 160, '가상중앙', CENTRAL));
  assert.deepStrictEqual([alone.label, alone.totalMin, alone.transfers], ['무궁화', 160, 0]);
  // 기록과 AI에게 보내는 요약에는 역 이름과 좌표가 없다.
  // 요금(fare)은 개인정보가 아니라서 들어간다. 이 가짜 길에는 요금이 없어서 null 이다.
  assert.deepStrictEqual(trip.summary(joined), { label: '버스 1번 → 무궁화', minutes: 172, transfers: 1, walkM: 200, fare: null });
});

// ── 지도 (코드만) ──

test('지도: 버스·지하철은 지나는 정류장 좌표를, 기차는 출발역과 도착역 좌표를 읽는다. 걷기에는 좌표가 없다', () => {
  const stations = [[10.001, 20.002], [10.003, 20.004], [10.005, 20.006]].map(([y, x], index) => ({ index, x: String(x), y: String(y) })); // 진짜 응답처럼 x(경도), y(위도)가 글자로 온다
  const routes = odsay.parseRoutes({ result: { path: [{ pathType: 2, info: { totalTime: 30 }, subPath: [
    { trafficType: 3, sectionTime: 3, distance: 200 },
    { trafficType: 2, sectionTime: 10, stationCount: 2, lane: [{ busNo: '7' }], startName: '가', endName: '나', startX: 20.002, startY: 10.001, endX: 20.006, endY: 10.005, passStopList: { stations } },
    { trafficType: 1, sectionTime: 10, stationCount: 3, lane: [{ name: '가상 1호선' }], startName: '다', endName: '라', startX: 20.01, startY: 10.01, endX: 20.02, endY: 10.02, passStopList: { stations: [{ x: 'x', y: '' }] } }, // 정류장 좌표가 이상하면 타는 곳과 내리는 곳만 쓴다
    { trafficType: 4, trainType: 3, sectionTime: 7, startName: '마', endName: '바', startX: 20.03, startY: 10.03, endX: 21, endY: 11 },
  ] }] } });
  assert.deepStrictEqual(routes[0].legs.map((l) => l.points), [
    [],
    [{ lat: 10.001, lng: 20.002 }, { lat: 10.003, lng: 20.004 }, { lat: 10.005, lng: 20.006 }],
    [{ lat: 10.01, lng: 20.01 }, { lat: 10.02, lng: 20.02 }],
    [{ lat: 10.03, lng: 20.03 }, { lat: 11, lng: 21 }],
  ]);
  // 기록과 AI에게 보내는 요약에는 좌표가 없다.
  assert.ok(!/10\.0|20\.0|points/.test(JSON.stringify(trip.summary(routes[0]))));
});

test('지도: 타는 구간은 정류장을 차례로 잇고, 걷기는 앞 구간의 끝(없으면 출발 위치)과 뒤 구간의 처음(없으면 목적지)을 잇는다', () => {
  const here = { lat: 10, lng: 20 };
  const dest = { lat: 10.05, lng: 20.05 };
  const ride = (type, ...pts) => ({ type, points: pts.map(([lat, lng]) => ({ lat, lng })) });
  const walk = { type: 'walk', points: [] };
  const drawn = trip.mapLegs({ legs: [walk, ride('subway', [10.01, 20], [10.02, 20], [10.03, 20]), walk, ride('bus', [10.031, 20.001], [10.049, 20.049]), walk] }, here, dest);
  assert.deepStrictEqual(drawn.legs, [
    { type: 'walk', points: [[10, 20], [10.01, 20]] },
    { type: 'subway', points: [[10.01, 20], [10.02, 20], [10.03, 20]] },
    { type: 'walk', points: [[10.03, 20], [10.031, 20.001]] },
    { type: 'bus', points: [[10.031, 20.001], [10.049, 20.049]] },
    { type: 'walk', points: [[10.049, 20.049], [10.05, 20.05]] },
  ]);
  assert.deepStrictEqual(drawn.stops, [[10.01, 20], [10.03, 20], [10.031, 20.001], [10.049, 20.049]]); // 타고 내리는 곳
  // 좌표가 없는 구간과 그 앞뒤의 걷기는 그리지 않는다(엉뚱한 곳을 곧게 잇지 않는다). 출발 위치를 모르면 첫 걷기 선도 그리지 않는다.
  assert.deepStrictEqual(trip.mapLegs({ legs: [walk, { type: 'bus' }, walk] }, here, dest), { legs: [], stops: [] });
  assert.deepStrictEqual(trip.mapLegs({ legs: [walk] }, here, dest).legs, [{ type: 'walk', points: [[10, 20], [10.05, 20.05]] }]); // 걷기만 있는 길
  assert.deepStrictEqual(trip.mapLegs({ legs: [walk, ride('bus', [10.01, 20], [91, 20], [10.02, 20])] }, null, dest).legs, [{ type: 'bus', points: [[10.01, 20], [10.02, 20]] }]);
});

// ── 서버: 검색, 출발 위치 직접 고르기, 다른 도시 ──

test('서버: 검색과 다른 도시', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const base = `http://${app.HOST}:${app.server.address().port}`;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  const START = Date.parse('2026-12-23T08:20:00+09:00');
  let clock = START;
  let aiCalls = [];
  const post = async (url, body = {}) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const state = async (mode) => (await fetch(`${base}/api/trip/state?mode=${mode}`)).json();
  const reset = () => {
    const dir = tmpDir();
    clock = START; // 앞 시험이 돌린 가짜 시계를 처음으로
    app.resetTrip('replay');
    app.resetTrip('live');
    Object.assign(app.deps, { outputDir: dir, placesFile: path.join(dir, 'places.json'), rulesFile: path.join(dir, 'my-rules.json'), homeFile: path.join(dir, 'home.json'), now: () => clock });
    aiCalls = [];
    app.deps.askAi = async (request) => {
      aiCalls.push(request);
      return { ok: true, output: { choice: 'A', reason: '더 빨라서' } };
    };
    app.deps.searchRoutes = async () => { throw new Error('시험에서 진짜 길찾기를 부르면 안 됩니다'); };
    app.deps.searchStations = async () => { throw new Error('시험에서 진짜 검색을 부르면 안 됩니다'); };
    app.deps.searchTrainStations = async () => { throw new Error('시험에서 진짜 기차역 검색을 부르면 안 됩니다'); };
  };
  const STATIONS = [
    { name: '나라중앙역', kind: 'train', lat: DEST.lat, lng: DEST.lng, area: '나라시 가상동', line: '' },
    { name: '가상중앙역', kind: 'train', lat: CENTRAL.lat, lng: CENTRAL.lng, area: '가상시 가상동', line: '' },
  ];
  const fakeStations = (answer = STATIONS) => {
    const asked = [];
    app.deps.searchStations = async (q) => {
      asked.push(q);
      if (answer instanceof Error) throw answer;
      return { stations: answer, source: 'api', usage: { count: asked.length, limit: 25 } };
    };
    return asked;
  };
  // 가짜 길찾기: 목적지까지 물으면 기차 길(inter)을, 역까지 물으면 시내 길(heads)을 준다.
  const fakeRoutes = (inter, heads = [route('버스 1번', 12)]) => {
    const calls = [];
    app.deps.searchRoutes = async (query, opts = {}) => {
      const toDest = query.to.lat === DEST.lat;
      calls.push({ what: toDest ? '목적지까지' : '출발역까지', from: query.from, to: query.to, gap: opts.gap });
      return { routes: toDest ? inter : heads, source: 'api', usage: { count: calls.length, limit: 25 } };
    };
    return calls;
  };
  const east = (m) => ({ lat: P0.lat, lng: P0.lng + m / (111195 * Math.cos(P0.lat * Math.PI / 180)) }); // 출발점에서 동쪽으로 m 미터 (두 역은 남북에 있다)
  const pickDest = async () => {
    await post('/api/trip/search', { mode: 'trip', q: '나라중앙' });
    return post('/api/trip/choose', { mode: 'trip', id: 0 });
  };

  await t.test('재생: 검색 → 고르기 → 길. 무엇을 검색해도 가상 결과가 나오고, 끝까지 가면 다시 검색부터 시작한다', async () => {
    reset();
    const start = await state('trip-replay');
    assert.deepStrictEqual([start.dest, start.card, start.results], [null, undefined, null]);
    assert.match((await post('/api/trip/search', { mode: 'trip-replay', q: '가' })).body.searchMessage.text, /두 글자 이상/);
    const found = (await post('/api/trip/search', { mode: 'trip-replay', q: '아무 말' })).body;
    assert.deepStrictEqual(found.results.items.map((s) => [s.name, s.kind]), [['가상마을역', '지하철역'], ['가상마을 입구', '버스 정류장'], ['가상마을 주민센터', '버스 정류장']]);
    assert.equal(found.map, undefined); // 목적지를 고르기 전에는 지도가 없고
    assert.ok(!/"lat"|"lng"|10\.05|20\.05/.test(JSON.stringify(found))); // 검색 결과 목록에는 좌표를 넣지 않는다
    assert.equal((await post('/api/trip/choose', { mode: 'trip-replay', id: 9 })).status, 404);
    const chosen = (await post('/api/trip/choose', { mode: 'trip-replay', id: 1 })).body;
    assert.deepStrictEqual([chosen.dest, chosen.card.headline, chosen.card.arrive, chosen.replay.step], ['가상마을 입구', '가상마을 입구까지 42분', '18:42 도착 예상', '1/4']);
    assert.deepStrictEqual(chosen.card.legs.map((l) => l.badge), ['걷기', '지하철', '걷기', '버스', '걷기']);
    assert.ok(!fs.existsSync(app.deps.placesFile)); // 재생은 저장 파일을 건드리지 않는다
    for (let i = 0; i < 3; i++) await post('/api/trip/replay/next', { mode: 'trip-replay' });
    assert.equal((await state('trip-replay')).replay.isLast, true);
    const again = (await post('/api/trip/replay/next', { mode: 'trip-replay' })).body;
    assert.deepStrictEqual([again.dest, again.card], [null, undefined]);
  });

  // Agent가 끝날 때까지 기다린다.
  const agentDone = async (mode) => {
    for (let i = 0; i < 200; i++) {
      const view = await state(mode);
      if (view.agent && view.agent.status === 'done') return view;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Agent가 끝나지 않았습니다');
  };

  await t.test('지도 파일은 이 서버가 직접 준다. 화면이 바깥에서 받아도 되는 것은 실시간의 지도 타일뿐이다', async () => {
    for (const url of ['/map.js', '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css', '/vendor/leaflet/images/marker-icon.png']) {
      assert.equal((await fetch(base + url)).status, 200, url);
    }
    const page = await fetch(base + '/');
    assert.equal(page.headers.get('content-security-policy'), "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org");
    assert.ok(!/(src|href)="(https?:)?\/\//.test(await page.text())); // 글꼴, 라이브러리를 바깥에서 불러오지 않는다
    const vendor = path.join(__dirname, '..', 'public', 'vendor', 'leaflet');
    assert.match(fs.readFileSync(path.join(vendor, 'leaflet.js'), 'utf8').slice(0, 200), /Leaflet 1\.9\.4,/);
    assert.match(fs.readFileSync(path.join(vendor, 'LICENSE'), 'utf8'), /BSD 2-Clause License/); // 라이선스 파일을 함께 둔다
    // 타일 주소와 출처 표시는 OpenStreetMap 타일 사용 규칙에 적힌 그대로다.
    const mapJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'map.js'), 'utf8');
    assert.ok(mapJs.includes("'https://tile.openstreetmap.org/{z}/{x}/{y}.png'"));
    assert.match(mapJs, /href="https:\/\/www\.openstreetmap\.org\/copyright"[^>]*>OpenStreetMap<\/a> contributors/);
  });

  await t.test('지도(재생): 배경 지도 없이 가상 좌표로 그린다. 상황이 바뀌면 파란 점이 옮겨 가고, 제안하는 길은 승인 전에만 함께 그린다', async () => {
    reset();
    const mode = 'trip-replay';
    assert.equal((await state(mode)).map, undefined); // 목적지를 고르기 전에는 지도가 없다
    await post('/api/trip/search', { mode, q: '아무 말' });
    const first = (await post('/api/trip/choose', { mode, id: 0 })).body;
    assert.deepStrictEqual([first.map.tiles, first.map.origin, first.map.dest, first.map.proposal], [false, [10, 20], [10.05, 20.05], null]);
    const legs = first.map.route.legs;
    assert.deepStrictEqual(legs.map((l) => [l.type, l.points.length]), [['walk', 2], ['subway', 9], ['walk', 2], ['bus', 6], ['walk', 2]]);
    assert.deepStrictEqual(legs[0].points, [[10, 20], legs[1].points[0]]); // 걷기 선은 출발 위치에서 첫 정류장으로
    assert.deepStrictEqual(legs[4].points, [legs[3].points[5], [10.05, 20.05]]); // 마지막 정류장에서 목적지로
    assert.equal(first.map.route.stops.length, 4);

    const next = async () => (await post('/api/trip/replay/next', { mode })).body;
    const second = await next();
    assert.deepStrictEqual(second.map.origin, [10.00027, 20]); // 50m를 넘지 않아 길은 다시 찾지 않아도 파란 점은 옮겨 간다
    assert.deepStrictEqual(second.map.route.legs.slice(1), legs.slice(1));
    const third = await next();
    assert.deepStrictEqual(third.map.origin, [10.015, 20]); // 멀리 이동: 1.6km 북쪽
    assert.deepStrictEqual(third.map.route.legs[0].points[0], [10.015, 20]); // 길도 새 위치에서 다시 그린다
    await agentDone(mode);
    await next();
    const fourth = await agentDone(mode);
    assert.equal(fourth.agent.proposal.label, '버스 900번');
    assert.deepStrictEqual(fourth.map.route.legs.map((l) => l.type), ['walk', 'subway', 'walk', 'bus', 'walk']); // 지금 길
    assert.deepStrictEqual(fourth.map.proposal.legs.map((l) => l.type), ['walk', 'bus', 'walk']); // 제안하는 길을 함께 보낸다
    // 두 길은 서로 다른 쪽으로 간다: 지금 길은 북쪽으로 먼저, 제안하는 길은 동쪽으로 먼저.
    const mid = (points) => points[Math.floor(points.length / 2)];
    assert.ok(mid(fourth.map.route.legs[1].points)[1] < 20.005 && mid(fourth.map.proposal.legs[1].points)[1] > 20.02);

    await post('/api/decision', { mode, proposalId: fourth.agent.id, decision: 'approved' });
    const after = await state(mode);
    assert.equal(after.map.proposal, null); // 승인하면 제안한 길만 남는다
    assert.deepStrictEqual(after.map.route, fourth.map.proposal);
    // 지도 좌표는 기록과 AI에게 보낸 글에 없다.
    const logs = logText(path.join(app.deps.outputDir, 'agent.jsonl')) + logText(path.join(app.deps.outputDir, 'approvals.jsonl'));
    const sent = aiCalls.map((c) => c.prompt + c.systemPrompt).join('\n');
    for (const secret of ['10.0', '20.0', 'points', 'stops', 'lat', 'lng']) {
      assert.ok(!logs.includes(secret), `기록에 ${secret}`);
      assert.ok(!sent.includes(secret), `AI에게 보낸 글에 ${secret}`);
    }
  });

  await t.test('지도(실시간): 좌표는 화면의 map 칸에만 보낸다. 조금만 움직여도 파란 점은 옮겨 가고, 거절하면 제안하는 길이 사라진다', async () => {
    reset();
    fakeStations();
    // 정류장 좌표가 든 가짜 길. 좌표마다 다른 숫자를 써서 어디로 새는지 찾을 수 있게 한다.
    const stops = (label, totalMin, ...pts) => ({
      ...route(label, totalMin),
      legs: [{ type: 'walk', min: 3, distanceM: 300, line: '', lanes: [], from: '', to: '', stops: null, points: [] },
        { type: 'bus', min: totalMin - 3, distanceM: 4000, line: label, lanes: [label], from: '비밀정류장', to: '우리집앞', stops: 2, points: pts.map(([lat, lng]) => ({ lat, lng })) }],
    });
    const r7 = (min) => stops('버스 7번', min, [10.0011, 20.0022], [10.5033, 20.5044], [11.9955, 20.0066]);
    const r9 = stops('버스 9번', 20, [10.0077, 20.0088], [11.4099, 19.6011], [11.9933, 19.9944]);
    let answer = [r7(30)];
    app.deps.searchRoutes = async () => ({ routes: answer, source: 'api', usage: { count: 2, limit: 25 } });
    await pickDest();
    const shown = (await post('/api/trip/position', P0)).body;
    assert.deepStrictEqual([shown.map.tiles, shown.map.origin, shown.map.dest, shown.map.proposal], [true, [P0.lat, P0.lng], [DEST.lat, DEST.lng], null]);
    assert.deepStrictEqual(shown.map.route.legs, [
      { type: 'walk', points: [[10, 20], [10.0011, 20.0022]] },
      { type: 'bus', points: [[10.0011, 20.0022], [10.5033, 20.5044], [11.9955, 20.0066]] },
    ]);
    const SECRETS = ['10.0011', '20.0022', '10.5033', '11.9955', '10.0077', '11.4099', '19.9944', '"lat"', '"lng"', 'points'];
    for (const secret of SECRETS) assert.ok(!outsideMap(shown).includes(secret), `map 칸 밖에 ${secret}`);

    // 30m만 움직임: 길은 다시 찾지 않지만 파란 점은 옮겨 간다.
    const near = (await post('/api/trip/position', east(30))).body;
    assert.deepStrictEqual(near.map.origin, [east(30).lat, east(30).lng]);
    assert.match(near.notes.join(' '), /다시 찾지 않았습니다/);

    // 400m 움직임: 더 빠른 길이 생겨 Agent가 제안한다. 지금 길과 제안하는 길을 함께 보낸다.
    answer = [r7(28), r9];
    await post('/api/trip/position', east(400));
    const proposed = await agentDone('trip');
    assert.deepStrictEqual(proposed.map.proposal.legs[1].points, [[10.0077, 20.0088], [11.4099, 19.6011], [11.9933, 19.9944]]);
    assert.deepStrictEqual(proposed.map.route.legs[1].points[1], [10.5033, 20.5044]);
    for (const secret of SECRETS) assert.ok(!outsideMap(proposed).includes(secret), `map 칸 밖에 ${secret}`);

    // 거절: 제안하는 길은 사라지고 지금 길은 그대로다.
    await post('/api/decision', { mode: 'trip', proposalId: proposed.agent.id, decision: 'rejected' });
    const after = await state('trip');
    assert.deepStrictEqual([after.map.proposal, after.map.route], [null, proposed.map.route]);

    // 기록과 AI에게 보낸 글에는 내 위치도, 목적지도, 정류장 좌표도 없다.
    const logs = logText(path.join(app.deps.outputDir, 'agent.jsonl')) + logText(path.join(app.deps.outputDir, 'approvals.jsonl'));
    const sent = aiCalls.map((c) => c.prompt + c.systemPrompt).join('\n');
    assert.equal(aiCalls.length, 1);
    for (const secret of [...SECRETS, '12.0', '10.0', 'stops', '비밀정류장']) {
      assert.ok(!logs.includes(secret), `기록에 ${secret}`);
      assert.ok(!sent.includes(secret), `AI에게 보낸 글에 ${secret}`);
    }
  });

  await t.test('실시간: 검색 결과에서 고르면 목적지가 되고 최근 고른 곳에 남는다. 검색어는 기록과 AI에게 가지 않는다', async () => {
    reset();
    const asked = fakeStations();
    const calls = fakeRoutes([route('버스 7번', 30), route('버스 8번', 40)]);
    const found = (await post('/api/trip/search', { mode: 'trip', q: '  비밀검색어  ' })).body;
    assert.deepStrictEqual(asked, ['비밀검색어']);
    assert.equal(found.results.items[0].kind, '기차역');
    assert.equal(calls.length, 0); // 고르기 전에는 길을 찾지 않는다
    const chosen = (await post('/api/trip/choose', { mode: 'trip', id: 0 })).body;
    assert.deepStrictEqual([chosen.dest, chosen.results, chosen.card], ['나라중앙역', null, undefined]); // 아직 위치를 모른다
    assert.deepStrictEqual(chosen.shortcuts.recent, ['나라중앙역']);
    const shown = (await post('/api/trip/position', P0)).body;
    assert.deepStrictEqual([shown.card.headline, shown.card.arrive, shown.card.caveat], ['나라중앙역까지 30분', '8:50 도착 예상', '예상']);
    assert.deepStrictEqual(shown.foot, ['8:20에 찾음', '50m 넘게 움직이면 다시 찾습니다 (찾은 뒤 3분은 쉽니다)', '오늘 남은 검색 24번']);

    // 더 빠른 길이 생겨 Agent가 돌고 승인까지 한 뒤에도, 검색어와 목적지 이름과 좌표는 기록과 AI에게 보낸 글에 없다.
    app.deps.searchRoutes = async () => ({ routes: [route('버스 7번', 28), route('버스 9번', 20)], source: 'api', usage: { count: 3, limit: 25 } });
    await post('/api/trip/position', east(400));
    let view;
    for (let i = 0; i < 200; i++) {
      view = await state('trip');
      if (view.agent && view.agent.status === 'done') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await post('/api/decision', { mode: 'trip', proposalId: view.agent.id, decision: 'approved' })).status, 200);
    assert.equal((await state('trip')).card.headline, '나라중앙역까지 20분');
    const logs = logText(path.join(app.deps.outputDir, 'agent.jsonl')) + logText(path.join(app.deps.outputDir, 'approvals.jsonl'));
    const sent = aiCalls.map((c) => c.prompt + c.systemPrompt).join('\n');
    for (const secret of ['비밀검색어', '나라중앙', 'lat', 'lng', '12.0', '10.0', '비밀정류장']) {
      assert.ok(!logs.includes(secret), `기록에 ${secret}`);
      assert.ok(!sent.includes(secret), `AI에게 보낸 글에 ${secret}`);
    }
    // 바로가기로 다시 고를 수 있고, 목적지를 지우면 검색 화면으로 돌아간다.
    assert.equal((await post('/api/trip/shortcut', { mode: 'trip', which: 'recent', index: 0 })).body.dest, '나라중앙역');
    assert.equal((await post('/api/trip/reset', { mode: 'trip' })).body.dest, null);
  });

  await t.test('실시간: 검색 오류, 결과 없음, 한도 초과를 구별해서 알리고 목적지는 그대로 둔다', async () => {
    reset();
    fakeStations(new odsay.OdsayError('api', '길찾기 API가 오류를 알렸습니다. (500 서버 내부 오류)'));
    const failed = (await post('/api/trip/search', { mode: 'trip', q: '가상역' })).body;
    assert.deepStrictEqual([failed.searchMessage.kind, failed.results, failed.dest], ['error', null, null]);
    fakeStations([]);
    const empty = (await post('/api/trip/search', { mode: 'trip', q: '가상역' })).body;
    assert.equal(empty.searchMessage.kind, 'empty');
    assert.match(empty.searchMessage.text, /찾은 곳이 없습니다/);
    fakeStations(new odsay.OdsayError('limit', '오늘 검색과 길찾기를 25번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.'));
    assert.match((await post('/api/trip/search', { mode: 'trip', q: '가상역' })).body.searchMessage.text, /25번 써서 멈췄습니다/);
    const asked = fakeStations();
    assert.match((await post('/api/trip/search', { mode: 'trip', q: '가' })).body.searchMessage.text, /두 글자 이상/);
    assert.equal(asked.length, 0); // 너무 짧으면 부르지 않는다
  });

  // 가짜 기차역 검색: 부른 이름을 모으고, 정해 둔 답을 준다.
  const fakeTrains = (answer, usage = { count: 2, limit: 25 }) => {
    const asked = [];
    app.deps.searchTrainStations = async (q) => {
      asked.push(q);
      if (answer instanceof Error) throw answer;
      return { stations: answer, source: 'api', usage };
    };
    return asked;
  };
  const BUS_STOPS = [
    { name: '나라역(시장)', kind: 'bus', lat: 12.001, lng: 20.001, area: '나라시 가상동', line: '' },
    { name: '나라역 건너편', kind: 'bus', lat: 12.002, lng: 20.002, area: '나라시 가상동', line: '' },
  ];
  const TRAIN = { name: '나라역', kind: 'train', lat: DEST.lat, lng: DEST.lng, area: '', line: '' };

  await t.test('검색: "역"으로 끝나는데 기차역·지하철역이 없으면 "역"을 뗀 이름으로 기차역을 한 번 더 찾아 맨 위에 합친다', async () => {
    reset();
    const asked = fakeStations(BUS_STOPS);
    const trains = fakeTrains([TRAIN]);
    const found = (await post('/api/trip/search', { mode: 'trip', q: '나라역' })).body;
    assert.deepStrictEqual([asked, trains], [['나라역'], ['나라']]);
    assert.deepStrictEqual(found.results.items.map((s) => [s.name, s.kind, s.badge, s.type]), [
      ['나라역', '기차역', '기차역', 'train'], ['나라역(시장)', '버스 정류장', '정류장', 'bus'], ['나라역 건너편', '버스 정류장', '정류장', 'bus'],
    ]);
    // 검색 한 번에 두 번을 썼으므로 남은 횟수도 두 번 줄어든다.
    assert.ok(found.foot.includes('오늘 남은 검색 23번'));
    assert.equal(found.results.note, '기차역을 함께 찾느라 검색을 두 번 썼습니다.');
    // 합친 목록에서 고른 기차역이 목적지가 된다.
    assert.equal((await post('/api/trip/choose', { mode: 'trip', id: 0 })).body.dest, '나라역');
  });

  await t.test('검색: 기차역을 더 찾지 않는 경우 - "역"으로 끝나지 않을 때, 이미 지하철역이 있을 때, "역"을 떼면 한 글자일 때', async () => {
    reset();
    const trains = fakeTrains([TRAIN]);
    fakeStations(BUS_STOPS);
    await post('/api/trip/search', { mode: 'trip', q: '나라시장' });
    fakeStations([BUS_STOPS[0], { name: '나라역', kind: 'subway', lat: 12, lng: 20, area: '', line: '가상 1호선' }]);
    const withSubway = (await post('/api/trip/search', { mode: 'trip', q: '나라역' })).body;
    assert.deepStrictEqual(withSubway.results.items.map((s) => s.badge), ['지하철역', '정류장']); // 지하철역이 버스 정류장보다 위
    assert.equal(withSubway.results.note, null);
    fakeStations(BUS_STOPS);
    await post('/api/trip/search', { mode: 'trip', q: '가역' });
    assert.deepStrictEqual(trains, []);
  });

  await t.test('검색: 기차역 검색이 실패하거나 한도를 넘어도 버스 정류장 결과는 그대로 보여 주고, 못 찾았다고 알린다', async () => {
    reset();
    fakeStations(BUS_STOPS);
    fakeTrains(new odsay.OdsayError('api', '길찾기 API가 오류를 알렸습니다. (500 서버 내부 오류)'));
    const failed = (await post('/api/trip/search', { mode: 'trip', q: '나라역' })).body;
    assert.deepStrictEqual(failed.results.items.map((s) => s.name), ['나라역(시장)', '나라역 건너편']);
    assert.match(failed.results.note, /기차역은 찾지 못했습니다/);
    fakeTrains(new odsay.OdsayError('limit', '오늘 검색과 길찾기를 25번 써서 멈췄습니다.'));
    assert.match((await post('/api/trip/search', { mode: 'trip', q: '나라역' })).body.results.note, /한도를 다 써서 기차역은 찾지 못했습니다/);
    fakeTrains([]); // 기차역이 없는 이름
    const none = (await post('/api/trip/search', { mode: 'trip', q: '나라역' })).body;
    assert.equal(none.results.items.length, 2);
  });

  await t.test('실시간: 출발 위치를 직접 고르면 그곳에서 찾고 "직접 고른 위치"라고 알린다. 브라우저 위치는 쓰지 않는다', async () => {
    reset();
    fakeStations();
    const calls = fakeRoutes([route('버스 7번', 30)]);
    await pickDest();
    await post('/api/trip/search', { mode: 'trip', q: '가상중앙', target: 'origin' });
    const picked = (await post('/api/trip/choose', { mode: 'trip', id: 1 })).body;
    assert.deepStrictEqual(picked.origin, { manual: true, name: '가상중앙역' });
    assert.equal(picked.dest, '나라중앙역'); // 목적지는 그대로다
    assert.deepStrictEqual(calls.map((c) => c.from), [CENTRAL]); // 위치를 보내지 않아도 바로 찾는다
    assert.ok(picked.foot.includes('직접 고른 위치에서 찾았습니다'));
    assert.deepStrictEqual(picked.shortcuts.recent, ['나라중앙역']); // 출발 위치는 최근 고른 곳에 넣지 않는다
    await post('/api/trip/position', east(5000)); // 브라우저 위치가 와도 무시한다
    assert.equal(calls.length, 1);
    const cleared = (await post('/api/trip/origin/clear', { mode: 'trip' })).body;
    assert.deepStrictEqual([cleared.origin.manual, cleared.card], [false, undefined]);
    await post('/api/trip/position', P0);
    assert.deepStrictEqual(calls.map((c) => c.from), [CENTRAL, P0]);
  });

  // 3분 쉬는 중이라고 답하는 가짜 길찾기 오류
  const waitError = (sec) => Object.assign(new odsay.OdsayError('wait', '방금 길을 찾아서 조금 뒤에 다시 찾습니다.'), { waitSec: sec });

  await t.test('목적지를 바꾼 직후 3분 쉬기에 걸리면, 로딩으로 두지 않고 남은 시간을 알린다. 시간이 지나 다시 시도하면 길이 나온다', async () => {
    reset();
    fakeStations();
    const calls = [];
    let waitSec = 0;
    app.deps.searchRoutes = async (query) => {
      calls.push(query);
      if (waitSec > 0) throw waitError(waitSec);
      return { routes: [route('버스 7번', 30)], source: 'api', usage: { count: calls.length, limit: 25 } };
    };
    await pickDest();
    assert.equal((await post('/api/trip/position', P0)).body.card.headline, '나라중앙역까지 30분'); // 첫 목적지는 길이 나온다

    // 바로 다른 목적지를 고른다: 길찾기는 "쉬는 중"이라고 답한다.
    waitSec = 130;
    await post('/api/trip/search', { mode: 'trip', q: '가상중앙' });
    const stuck = (await post('/api/trip/choose', { mode: 'trip', id: 1 })).body;
    assert.equal(stuck.dest, '가상중앙역');
    assert.equal(stuck.card, undefined); // 보여 줄 길은 없지만
    assert.deepStrictEqual([stuck.message.kind, stuck.message.text], ['wait', '방금 다른 길을 찾아서 잠시 쉬는 중이에요. 3분 뒤에 찾을 수 있어요.']); // 안내가 있다
    // 시간이 흐르면 남은 시간이 줄어든다. 1분이 안 남으면 초로 알린다.
    clock += 70 * 1000;
    assert.match((await state('trip')).message.text, /1분 뒤에 찾을 수 있어요/);
    clock += 30 * 1000;
    assert.match((await state('trip')).message.text, /30초 뒤에 찾을 수 있어요/);
    // 쉬는 시간이 끝난 뒤 "다시 시도"를 누르면 길이 나오고 안내는 사라진다.
    clock += 31 * 1000;
    assert.equal((await state('trip')).message, undefined);
    waitSec = 0;
    const done = (await post('/api/trip/retry', { mode: 'trip' })).body;
    assert.deepStrictEqual([done.card.headline, done.message], ['가상중앙역까지 30분', undefined]);
  });

  await t.test('이미 받아 둔 내 위치가 있으면 목적지를 바꿀 때 새로 기다리지 않고 그것으로 찾는다. 5분이 넘은 위치는 쓰지 않는다', async () => {
    reset();
    fakeStations();
    const calls = fakeRoutes([route('버스 7번', 30)]);
    await pickDest();
    assert.equal(calls.length, 0); // 아직 위치를 모른다
    await post('/api/trip/position', P0);
    assert.equal(calls.length, 1);
    // 다른 목적지를 고른다: 위치를 다시 보내지 않아도 받아 둔 위치로 바로 찾는다.
    await post('/api/trip/search', { mode: 'trip', q: '가상중앙' });
    const chosen = (await post('/api/trip/choose', { mode: 'trip', id: 1 })).body;
    assert.deepStrictEqual([calls.length, calls[1].from], [2, P0]);
    assert.equal(chosen.card.headline, '가상중앙역까지 12분'); // 가짜 길찾기는 이 목적지에 12분짜리 길을 준다
    assert.deepStrictEqual(chosen.map.origin, [P0.lat, P0.lng]); // 받아 둔 위치는 지도의 파란 점으로만 보낸다
    assert.ok(!/"lat"|"lng"|"points"/.test(outsideMap(chosen)));
    // 목적지를 지웠다가 5분 뒤에 다시 고르면, 오래된 위치는 쓰지 않고 새 위치를 기다린다.
    await post('/api/trip/reset', { mode: 'trip' });
    clock += 6 * 60 * 1000;
    const later = await pickDest();
    assert.deepStrictEqual([calls.length, later.body.card, later.body.message], [2, undefined, undefined]);
  });

  await t.test('출발 위치를 직접 골랐을 때도 쉬는 중이면 남은 시간을 알리고, 다시 시도하면 그곳에서 찾는다', async () => {
    reset();
    fakeStations();
    let waiting = true;
    const calls = [];
    app.deps.searchRoutes = async (query) => {
      calls.push(query);
      if (waiting) throw waitError(45);
      return { routes: [route('버스 7번', 30)], source: 'api', usage: { count: 1, limit: 25 } };
    };
    await pickDest();
    await post('/api/trip/search', { mode: 'trip', q: '가상중앙', target: 'origin' });
    const picked = (await post('/api/trip/choose', { mode: 'trip', id: 1 })).body;
    assert.match(picked.message.text, /45초 뒤에 찾을 수 있어요/);
    waiting = false;
    const done = (await post('/api/trip/retry', { mode: 'trip' })).body;
    assert.deepStrictEqual([done.card.headline, calls[1].from], ['나라중앙역까지 30분', CENTRAL]);
  });

  await t.test('다른 도시: 기차 구간과 출발역까지의 길을 따로 불러 합치고, 움직이면 출발역까지의 길만 다시 부른다', async () => {
    reset();
    fakeStations();
    const calls = fakeRoutes(
      [rail('KTX', 60, '가상중앙', CENTRAL, FAR_END), rail('무궁화', 160, '가상중앙', CENTRAL), rail('ITX', 150, '가상남부', SOUTH), rail('섞인 길', 100, '가상중앙', CENTRAL, DEST, { mixed: true })],
      [route('버스 1번', 12), route('버스 2번', 20)],
    );
    await pickDest();
    const first = (await post('/api/trip/position', east(1000))).body; // 중앙역에서 약 1.1km
    assert.deepStrictEqual(calls.map((c) => [c.what, c.gap]), [['목적지까지', undefined], ['출발역까지', false]]);
    assert.deepStrictEqual(calls[1].to, CENTRAL);
    assert.deepStrictEqual([first.card.headline, first.card.arrive, first.card.caveat], ['나라중앙역까지 2시간 52분', '11:12 도착 예상', '예상 · 기차 기다리는 시간 제외']);
    assert.deepStrictEqual(first.card.legs.map((l) => l.badge), ['걷기', '버스', '기차']);
    assert.match(first.card.summary, /^버스 1번 → 무궁화 · 환승 1번/);
    assert.match(first.notes.join(' / '), /도착역이 목적지에서 먼 길 1개는 뺐습니다 \/ 기차와 버스를 갈아타는 길 1개는/);

    // 400m 움직임: 출발역까지의 길만 다시 부르고, 기차 구간은 저장해 둔 것을 쓴다. 이때는 3분 쉬기를 따진다.
    await post('/api/trip/position', east(1400));
    assert.deepStrictEqual(calls.slice(2).map((c) => [c.what, c.gap]), [['출발역까지', undefined]]);
    // 6km 넘게 움직임: 출발역이 바뀔 수 있으므로 기차 구간도 다시 부른다.
    await post('/api/trip/position', east(8000));
    assert.deepStrictEqual(calls.slice(3).map((c) => c.what), ['목적지까지', '출발역까지']);
  });

  await t.test('다른 도시: 이미 출발역에 있으면 한 번만 부른다. 도착역이 목적지와 다르면 들어 있지 않다고 적는다', async () => {
    reset();
    fakeStations();
    const calls = fakeRoutes([rail('KTX', 60, '가상중앙', CENTRAL, FAR_END)]);
    await pickDest();
    const view = (await post('/api/trip/position', P0)).body; // 중앙역에서 약 440m
    assert.deepStrictEqual(calls.map((c) => c.what), ['목적지까지']);
    assert.equal(view.card.headline, '나라북부까지 1시간'); // 큰 글씨는 도착역까지의 시간이다
    assert.equal(view.card.caveat, '예상 · 기차 기다리는 시간 제외 · 역에서 목적지까지는 들어 있지 않습니다');
    assert.deepStrictEqual(view.card.legs.map((l) => l.badge), ['기차']);
  });

  await t.test('다른 도시: 출발역까지의 길찾기가 실패하면 오류를 알리고, 기차 구간은 저장해 두어 다시 부르지 않는다', async () => {
    reset();
    fakeStations();
    const calls = fakeRoutes([rail('무궁화', 160, '가상중앙', CENTRAL)]);
    const ok = app.deps.searchRoutes;
    app.deps.searchRoutes = async (query, opts) => {
      if (query.to.lat !== DEST.lat) {
        calls.push({ what: '출발역까지(실패)' });
        throw new odsay.OdsayError('api', '길찾기 API가 오류를 알렸습니다. (500 서버 내부 오류)');
      }
      return ok(query, opts);
    };
    await pickDest();
    const failed = (await post('/api/trip/position', east(1000))).body;
    assert.deepStrictEqual([failed.message.kind, failed.card], ['error', undefined]);
    assert.match(failed.message.text, /5분 뒤에 다시 찾습니다/);
    app.deps.searchRoutes = ok;
    clock += 5 * 60 * 1000;
    const later = (await post('/api/trip/position', east(1000))).body;
    assert.deepStrictEqual(calls.map((c) => c.what), ['목적지까지', '출발역까지(실패)', '출발역까지']);
    assert.equal(later.card.headline, '나라중앙역까지 2시간 52분');
  });
});
