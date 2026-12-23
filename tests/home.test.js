'use strict';
// "집으로" 모드 시험. 진짜 ODsay와 진짜 AI는 부르지 않는다. 좌표, 길, 응답은 모두 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = require('../lib/home');
const homeAgent = require('../lib/home-agent');
const odsay = require('../lib/odsay');
const agent = require('../lib/agent');
const app = require('../server');

// 혹시라도 진짜 길찾기를 부르면 바로 알 수 있게 막아 둔다.
app.deps.searchRoutes = async () => { throw new Error('시험에서 진짜 길찾기를 부르면 안 됩니다'); };

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

// 가짜 길 하나. sig 가 같으면 같은 길이다.
const route = (label, totalMin, transfers = 0, walkM = 300) => ({
  label, totalMin, transfers, walkM, signature: `sig:${label}`,
  legs: [{ type: 'walk', min: 3, distanceM: walkM, line: '', lanes: [], from: '', to: '', stops: null },
    { type: 'bus', min: totalMin - 3, distanceM: 4000, line: label, lanes: [label], from: '비밀정류장', to: '우리집앞', stops: 5 }],
});

// ── 300m 기준 ──

test('지난번에 찾은 곳에서 300m 넘게 움직였을 때만 다시 찾는다', () => {
  const start = { lat: 10.0, lng: 20.0 };
  const north = (m) => ({ lat: 10.0 + m / 111195, lng: 20.0 }); // 북쪽으로 m 미터
  assert.equal(home.movedEnough(null, start), true); // 처음
  assert.equal(home.movedEnough(start, north(299)), false);
  assert.equal(home.movedEnough(start, north(301)), true);
  assert.equal(Math.round(home.movedMeters(start, north(200))), 200);
});

test('이상한 좌표는 받지 않는다', () => {
  assert.equal(home.validPoint({ lat: 10, lng: 20 }), true);
  for (const bad of [null, {}, { lat: '10', lng: 20 }, { lat: 91, lng: 20 }, { lat: 10, lng: 181 }, { lat: NaN, lng: 20 }, { lat: 0, lng: 0 }]) {
    assert.equal(home.validPoint(bad), false);
  }
});

// ── 3분 기준 ──

test('지금 계획보다 3분 이상 빠른 길만, 빠른 순서로 최대 3개 뽑는다', () => {
  const plan = { route: route('버스 1번', 40), setAtMin: 0 };
  const routes = [route('버스 1번', 30), route('버스 2번', 28), route('버스 3번', 27), route('버스 4번', 20), route('버스 5번', 25), route('버스 6번', 26), route('버스 7번', 35)];
  const { current, list } = home.candidates(plan, routes, 10);
  assert.equal(current.minutes, 30); // 같은 길이 다시 찾은 결과에 있으면 그 시간을 쓴다
  assert.equal(current.how, 'found');
  // 28분은 2분만 빨라서 빠진다. 27분(3분 빠름)은 들어가지만 네 번째라서 잘린다.
  assert.deepStrictEqual(list.map((c) => [c.id, c.route.totalMin, c.gainMin]), [['A', 20, 10], ['B', 25, 5], ['C', 26, 4]]);

  const edge = home.candidates(plan, [route('버스 1번', 30), route('버스 2번', 28), route('버스 3번', 27)], 10);
  assert.deepStrictEqual(edge.list.map((c) => c.route.label), ['버스 3번']);
  assert.deepStrictEqual(home.candidates(plan, [route('버스 1번', 30), route('버스 2번', 28)], 10).list, []);
});

test('지금 계획이 다시 찾은 결과에 없으면 "처음 시간 - 지난 시간"으로 견준다', () => {
  const plan = { route: route('버스 1번', 40), setAtMin: 100 };
  const { current, list } = home.candidates(plan, [route('버스 2번', 28), route('버스 3번', 26)], 110); // 10분 지남 → 30분 남음
  assert.equal(current.minutes, 30);
  assert.equal(current.how, 'elapsed');
  assert.deepStrictEqual(list.map((c) => [c.route.label, c.gainMin]), [['버스 3번', 4]]);
});

test('이미 한 구간을 탄 뒤에는 남은 구간만 있는 길도 같은 길로 본다', () => {
  const full = { ...route('지하철 → 버스', 40), signature: 'subway:1>bus:55' };
  const rest = { ...route('버스 55번', 12), signature: 'bus:55' };
  const { current, list } = home.candidates({ route: full, setAtMin: 0 }, [rest, route('버스 9번', 10)], 25);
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
  const day = home.withoutNightBuses(routes, 18);
  assert.equal(day.dropped, 3);
  assert.deepStrictEqual(day.routes.map((r) => r.label), ['낮 버스', '심야 말고 다른 버스도 있는 구간', 'N으로 시작하지만 심야가 아닌 이름']);
  for (const hour of [23, 0, 3]) assert.equal(home.withoutNightBuses(routes, hour).dropped, 0);
  for (const hour of [4, 12, 22]) assert.equal(home.withoutNightBuses(routes, hour).dropped, 3);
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
  const result = await homeAgent.run({ current, list, mode: 'home-replay' }, {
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
  const result = await homeAgent.run({ current, list }, {
    askAi: answer({ choice: '그대로 가기', reason: '4분 빨라지지만 두 번 더 갈아타야 해서', rejected: [{ id: 'A', reason: '걷는 거리가 늘어서' }] }), logFile: tmpLog(),
  });
  assert.equal(result.proposal, null);
  assert.equal(result.failure, null);
  assert.equal(result.keep.reason, '4분 빨라지지만 두 번 더 갈아타야 해서');
  assert.equal(result.keep.rejected[0].label, '버스 900번');
});

test('AI가 후보에 없는 길을 고르거나 실패하면, 가장 빠른 후보를 "AI 제안 없음"으로 돌려준다', async () => {
  const outside = await homeAgent.run({ current, list }, { askAi: answer({ choice: 'C', reason: '더 빨라 보여서' }), logFile: tmpLog() });
  assert.equal(outside.proposal.byAi, false);
  assert.equal(outside.proposal.id, 'A'); // 가장 빠른 후보
  assert.match(outside.failure, /후보에 없는 길/);

  const failed = await homeAgent.run({ current, list }, { askAi: async () => ({ ok: false, reason: 'AI가 오류를 돌려주었습니다' }), logFile: tmpLog() });
  assert.equal(failed.proposal.byAi, false);
  assert.equal(failed.proposal.id, 'A');

  const thrown = await homeAgent.run({ current, list }, { askAi: async () => { throw new Error('x'); }, logFile: tmpLog() });
  assert.equal(thrown.proposal.byAi, false);

  let timer;
  const never = () => new Promise((resolve) => { timer = setTimeout(resolve, 5000); });
  const slow = await homeAgent.run({ current, list }, { askAi: never, logFile: tmpLog(), timeoutMs: 50 });
  clearTimeout(timer);
  assert.equal(slow.proposal.byAi, false);
  assert.match(slow.failure, /안에 끝나지 않았습니다/);
});

test('AI에게는 고를 수 있는 것만 알려 주고, 좌표와 정류장 이름은 보내지 않는다', async () => {
  const calls = [];
  const logFile = tmpLog();
  await homeAgent.run({ current, list }, { askAi: async (request) => { calls.push(request); return { ok: true, output: { choice: 'A', reason: '가장 빨라서' } }; }, logFile });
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

const HEAD = { first: '집까지 42분 · 지하철 가상 1호선 → 버스 55번', third: '집까지 32분 · 지하철 가상 1호선 → 버스 55번', fourth: '집까지 24분 · 지하철 가상 1호선 → 버스 55번' };

test('서버', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const base = `http://${app.HOST}:${app.server.address().port}`;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  let aiCalls = [];
  let clock = Date.parse('2026-12-23T18:00:00+09:00');
  const get = async (mode = 'home-replay') => (await fetch(`${base}/api/home/state?mode=${mode}`)).json();
  const post = async (url, body = {}) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  // 처음 상태로 돌리고, 가짜 AI 응답과 새 임시 폴더를 끼운다.
  const reset = (outputs = []) => {
    const dir = tmpDir();
    app.resetHome('replay');
    app.resetHome('live');
    app.state.agent.live = null;
    app.state.liveAgentHistory = [];
    app.deps.outputDir = dir;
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
  const next = async () => (await post('/api/home/replay/next')).body;
  const waitDone = async (mode = 'home-replay') => {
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

  await t.test('재생: 처음에는 가장 빠른 길을 보여 주고, 300m를 넘지 않으면 다시 찾지 않는다', async () => {
    reset();
    const first = await get();
    assert.equal(first.headline, HEAD.first);
    assert.match(first.estimate, /^예상 시간입니다/);
    assert.equal(first.legs.length, 5);
    assert.equal(first.agent, undefined);
    assert.equal((await get()).headline, HEAD.first); // 다시 불러도 그대로

    const second = await next(); // 200m 걸어감
    assert.equal(second.headline, HEAD.first); // 다시 찾지 않아서 그대로
    assert.match(second.notes.join(' '), /200m 움직였습니다.*다시 찾지 않았습니다/);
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
    assert.equal((await post('/api/decision', { mode: 'home-replay', proposalId: done.agent.id, decision: 'approved' })).status, 404);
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

    const res = await post('/api/decision', { mode: 'home-replay', proposalId: view.agent.id, decision: 'approved' });
    assert.equal(res.status, 200);
    const after = await get();
    assert.equal(after.headline, '집까지 17분 · 버스 900번');
    assert.equal(after.agent.decision, 'approved');
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['decision', 'changed']);
    assert.equal((await post('/api/decision', { mode: 'home-replay', proposalId: view.agent.id, decision: 'rejected' })).status, 409);
    // 기록에는 노선, 시간, 환승, 걷는 거리만 남는다. 좌표와 정류장 이름은 없다.
    const logs = fs.readFileSync(path.join(app.deps.outputDir, 'approvals.jsonl'), 'utf8') + fs.readFileSync(path.join(app.deps.outputDir, 'agent.jsonl'), 'utf8');
    assert.ok(!/lat|lng|10\.0|20\.0|가상터미널|가상마을/.test(logs));
    for (const call of aiCalls) assert.ok(!/lat|lng|10\.0|20\.0|가상터미널|가상마을/.test(call.prompt));
  });

  await t.test('재생: 거절하면 계획이 그대로이고, 거절한 뒤 바꾸려는 요청도 거절한다', async () => {
    reset([KEEP, PICK_A]);
    const view = await untilFourth();
    assert.equal((await post('/api/decision', { mode: 'home-replay', proposalId: view.agent.id, decision: 'rejected' })).status, 200);
    const after = await get();
    assert.equal(after.headline, HEAD.fourth);
    assert.equal(after.agent.decision, 'rejected');
    assert.equal(aiCalls.length, 2);
    assert.equal((await post('/api/plan/change', { mode: 'home-replay', proposalId: view.agent.id })).status, 403);
    assert.equal((await get()).headline, HEAD.fourth);
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['decision', 'refused']);
  });

  await t.test('재생: 승인 없이 계획을 바꾸려는 요청은 거절한다', async () => {
    reset([KEEP, PICK_A]);
    const view = await untilFourth();
    assert.equal((await post('/api/plan/change', { mode: 'home-replay', proposalId: view.agent.id })).status, 403);
    assert.equal((await post('/api/plan/change', { mode: 'home-replay', proposalId: 'made-up' })).status, 403);
    assert.equal((await get()).headline, HEAD.fourth);
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['refused', 'refused']);
  });

  await t.test('재생: AI가 실패하면 가장 빠른 후보를 "AI 제안 없음"으로 보여 주고, 이때도 승인해야 바뀐다', async () => {
    reset([KEEP, null]);
    const view = await untilFourth();
    assert.equal(view.agent.proposal.byAi, false);
    assert.equal(view.agent.proposal.label, '버스 900번');
    assert.equal(view.headline, HEAD.fourth);
    await post('/api/decision', { mode: 'home-replay', proposalId: view.agent.id, decision: 'approved' });
    assert.equal((await get()).headline, '집까지 17분 · 버스 900번');
  });

  // ── 실시간 (가짜 길찾기) ──

  const HOME = { lat: 10.05, lng: 20.05 };
  const at = (m) => ({ lat: 10.0 + m / 111195, lng: 20.0 }); // 출발점에서 북쪽으로 m 미터
  // 가짜 길찾기: 부른 횟수를 세고, 정해 둔 답을 차례로 준다.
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
    const before = await post('/api/home/position', at(0));
    assert.equal(before.body.hasHome, false);
    assert.equal(calls.length, 0);
    assert.equal((await post('/api/home/save', { lat: 'x', lng: 1 })).status, 400);
    assert.equal((await post('/api/home/save', HOME)).status, 200);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(app.deps.homeFile, 'utf8')), HOME);
    const after = await post('/api/home/position', at(0));
    assert.equal(after.body.hasHome, true);
    assert.equal(after.body.headline, '집까지 40분 · 버스 1번');
    assert.deepStrictEqual(calls[0], { from: at(0), to: HOME });
    assert.equal((await post('/api/home/position', { lat: 999, lng: 0 })).status, 400);
  });

  await t.test('실시간: 300m 넘게 움직였을 때만 다시 찾고, 3분 이상 빠른 길이 있을 때만 Agent가 돈다', async () => {
    reset([{ choice: 'A', reason: '갈아타지 않고 더 빨라서' }]);
    const calls = fakeSearch([
      [route('버스 1번', 40), route('버스 2번', 45)],
      [route('버스 1번', 36), route('버스 2번', 34)], // 2분만 빠름
      [route('버스 1번', 30), route('버스 2번', 26)], // 4분 빠름
    ]);
    await post('/api/home/save', HOME);
    assert.equal((await post('/api/home/position', at(0))).body.headline, '집까지 40분 · 버스 1번');
    await Promise.all([post('/api/home/position', at(100)), post('/api/home/position', at(250)), post('/api/home/position', at(299))]);
    assert.equal(calls.length, 1); // 300m를 넘지 않았다

    const moved = await post('/api/home/position', at(320));
    assert.equal(calls.length, 2);
    assert.equal(moved.body.headline, '집까지 36분 · 버스 1번');
    assert.equal(moved.body.agent, undefined); // 2분 빠른 길로는 Agent가 시작하지 않는다
    assert.equal(aiCalls.length, 0);

    await post('/api/home/position', at(500)); // 지난번(320m)에서 180m
    assert.equal(calls.length, 2);
    const far = await post('/api/home/position', at(700));
    assert.equal(calls.length, 3);
    assert.equal(far.body.headline, '집까지 30분 · 버스 1번');
    assert.equal(far.body.agent.candidates[0].gainMin, 4);
    const done = await waitDone('home');
    assert.equal(done.agent.proposal.label, '버스 2번');
    assert.equal(done.headline, '집까지 30분 · 버스 1번'); // 승인 전에는 그대로
    assert.equal((await post('/api/plan/change', { mode: 'home', proposalId: done.agent.id })).status, 403);
    await post('/api/decision', { mode: 'home', proposalId: done.agent.id, decision: 'approved' });
    assert.equal((await get('home')).headline, '집까지 26분 · 버스 2번');
    assert.equal(aiCalls.length, 1);
  });

  await t.test('실시간: API 오류는 쉬운 말로 알리고, 보던 계획은 그대로 두며, 바로 다시 부르지 않는다', async () => {
    reset();
    const calls = fakeSearch([[route('버스 1번', 40)], new odsay.OdsayError('api', '길찾기 API가 오류를 알렸습니다. (500 서버 내부 오류)'), [route('버스 1번', 30)]]);
    await post('/api/home/save', HOME);
    await post('/api/home/position', at(0));
    const failed = await post('/api/home/position', at(400));
    assert.equal(failed.body.message.kind, 'error');
    assert.match(failed.body.message.text, /오류를 알렸습니다.*5분 뒤에 다시 찾습니다/);
    assert.equal(failed.body.headline, '집까지 40분 · 버스 1번');
    await post('/api/home/position', at(800));
    assert.equal(calls.length, 2); // 5분 안에는 다시 부르지 않는다
    clock += 5 * 60 * 1000;
    const again = await post('/api/home/position', at(800));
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
    await post('/api/home/save', HOME);
    const evening = await post('/api/home/position', at(0));
    assert.equal(evening.body.headline, '집까지 40분 · 버스 1번');
    assert.ok(evening.body.notes.includes('심야버스 길 2개는 뺐습니다'));

    reset();
    clock = Date.parse('2026-12-23T23:30:00+09:00');
    fakeSearch(answers);
    await post('/api/home/save', HOME);
    const late = await post('/api/home/position', at(0));
    assert.equal(late.body.headline, '집까지 30분 · 버스 N75번');
    assert.ok(!late.body.notes.join(' ').includes('심야버스'));
    clock = Date.parse('2026-12-23T19:00:00+09:00');
  });

  await t.test('실시간: 길찾기 사이에 3분을 쉬는 동안에는 오류 없이 보던 계획을 그대로 보여 준다', async () => {
    reset();
    const calls = fakeSearch([[route('버스 1번', 40)], new odsay.OdsayError('wait', '방금 길을 찾아서 2분쯤 뒤에 다시 찾습니다.'), [route('버스 1번', 33)]]);
    await post('/api/home/save', HOME);
    await post('/api/home/position', at(0));
    const jumped = await post('/api/home/position', at(900)); // 와이파이 위치가 튄 경우
    assert.equal(jumped.body.message, undefined);
    assert.equal(jumped.body.headline, '집까지 40분 · 버스 1번');
    assert.match(jumped.body.notes.join(' '), /2분쯤 뒤에 다시 찾습니다.*3분을 쉽니다/);
    const later = await post('/api/home/position', at(900)); // 쉬는 시간이 지나면 다시 찾는다
    assert.equal(calls.length, 3);
    assert.equal(later.body.headline, '집까지 33분 · 버스 1번');
    assert.ok(!later.body.notes.join(' ').includes('3분을 쉽니다'));
  });

  await t.test('실시간: 하루 한도를 넘으면 멈췄다고 화면에 알린다', async () => {
    reset();
    fakeSearch([[route('버스 1번', 40)], new odsay.OdsayError('limit', '오늘 길찾기를 25번 써서 멈췄습니다. 내일 다시 찾을 수 있습니다.')]);
    await post('/api/home/save', HOME);
    await post('/api/home/position', at(0));
    const stopped = await post('/api/home/position', at(400));
    assert.equal(stopped.body.message.kind, 'error');
    assert.match(stopped.body.message.text, /25번 써서 멈췄습니다/);
    assert.equal(stopped.body.headline, '집까지 40분 · 버스 1번');
  });

  await t.test('실시간: 집에서 700m 안이면 오류가 아니라 집 근처라고 알린다', async () => {
    reset();
    fakeSearch([new odsay.OdsayError('near', '집에서 700m 안에 있습니다. 걸어가면 됩니다.')]);
    await post('/api/home/save', HOME);
    const near = await post('/api/home/position', at(0));
    assert.equal(near.body.message.kind, 'empty');
    assert.equal(near.body.headline, undefined);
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
