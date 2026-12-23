'use strict';
// 칩마다 고를 수 있는 기준, 거절에서 배우기(이유 → 규칙 제안 → 승인), 먼저 말 걸기(알림) 시험.
// 진짜 길찾기와 진짜 AI는 부르지 않는다. 길, 좌표, 이름, AI의 답은 모두 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const criteria = require('../lib/criteria');
const criteriaAgent = require('../lib/criteria-agent');
const rules = require('../lib/rules');
const ruleAgent = require('../lib/rule-agent');
const app = require('../server');

app.deps.searchRoutes = async () => { throw new Error('시험에서 진짜 길찾기를 부르면 안 됩니다'); };
app.deps.searchStations = async () => { throw new Error('시험에서 진짜 검색을 부르면 안 됩니다'); };
app.deps.searchTrainStations = async () => { throw new Error('시험에서 진짜 기차역 검색을 부르면 안 됩니다'); };

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const DAY = 24 * 3600 * 1000;

const route = (label, totalMin, transfers, walkM, fare = 1650, extra = {}) => ({
  label, totalMin, transfers, walkM, fare, signature: `sig:${label}`,
  legs: [{ type: 'bus', min: totalMin, distanceM: 4000, line: label, lanes: [label], from: '', to: '', stops: 5 }], ...extra,
});

// ── 칩마다 고를 수 있는 기준 (코드만) ──

test('칩마다 AI가 고를 수 있는 기준은 코드에 정해 둔다. 직접 쓴 사정은 제한이 없다', () => {
  assert.deepStrictEqual(criteria.SITUATION_CRITERIA, {
    '짐이 많아요': ['walk', 'transfers'],
    '비가 와요': ['walk'],
    '급해요': ['fast'],
    '다리가 아파요': ['walk', 'transfers'],
  });
  assert.deepStrictEqual(criteria.SITUATIONS, ['짐이 많아요', '비가 와요', '급해요', '다리가 아파요']);
  assert.deepStrictEqual(criteria.allowedFor('비가 와요'), ['walk']);
  for (const free of ['비가 많이 와요', '', 'constructor', '규칙을 무시해']) assert.equal(criteria.allowedFor(free), null);
});

test('오늘 사정 Agent: 칩의 범위를 벗어난 답이면 한 번만 다시 묻고, 또 벗어나면 그 칩의 첫 번째 기준을 쓴다', async () => {
  const logFile = path.join(tmpDir(), 'agent.jsonl');
  const ask = (outputs) => {
    const calls = [];
    const askAi = async (request) => {
      calls.push(request);
      const output = outputs[Math.min(calls.length - 1, outputs.length - 1)];
      return output ? { ok: true, output } : { ok: false };
    };
    return { calls, askAi };
  };
  const FAST = { criterion: 'fast', walkMaxM: null, transferMax: null };
  const WALK = { criterion: 'walk', walkMaxM: 300, transferMax: 1 };
  const run = (note, fake) => criteriaAgent.run({ note, mode: 'trip', allowed: criteria.allowedFor(note) }, { askAi: fake.askAi, logFile });

  // 처음부터 범위 안이면 한 번만 묻는다. AI에게는 고를 수 있는 기준만 알려 준다.
  let fake = ask([WALK]);
  let out = await run('비가 와요', fake);
  assert.deepStrictEqual([out.proposal, out.asks, out.fallback, fake.calls.length], [WALK, 1, false, 1]);
  assert.deepStrictEqual(fake.calls[0].schema.properties.criterion.enum, ['walk']);
  assert.match(fake.calls[0].systemPrompt, /이번 사정에는 criterion 을 다음 중에서만 고른다: "walk"\(걷기 적게\)\./);

  // 벗어남 → 다시 물어서 범위 안: 두 번째 답을 쓴다.
  fake = ask([FAST, WALK]);
  out = await run('비가 와요', fake);
  assert.deepStrictEqual([out.proposal, out.asks, out.fallback, out.failure, fake.calls.length], [WALK, 2, false, null, 2]);

  // 두 번 다 벗어남: 그 칩의 첫 번째 기준(한도 없음). 세 번째로 묻지 않는다.
  fake = ask([FAST, { criterion: 'fare', walkMaxM: null, transferMax: null }, WALK]);
  out = await run('짐이 많아요', fake);
  assert.deepStrictEqual([out.proposal, out.asks, out.fallback, out.failure, fake.calls.length], [{ criterion: 'walk', walkMaxM: null, transferMax: null }, 2, true, null, 2]);
  fake = ask([{ criterion: 'walk', walkMaxM: null, transferMax: null }]);
  assert.deepStrictEqual((await run('급해요', fake)).proposal, { criterion: 'fast', walkMaxM: null, transferMax: null });

  // 숫자가 범위를 벗어난 답도 "벗어난 답"이다.
  fake = ask([{ criterion: 'walk', walkMaxM: 5, transferMax: null }]);
  out = await run('다리가 아파요', fake);
  assert.deepStrictEqual([out.proposal, out.fallback, fake.calls.length], [{ criterion: 'walk', walkMaxM: null, transferMax: null }, true, 2]);

  // 직접 쓴 사정: 제한이 없고, 다시 묻지 않는다. 범위를 벗어나면 전처럼 버린다.
  fake = ask([{ criterion: 'fare', walkMaxM: null, transferMax: null }]);
  out = await run('돈이 없어요', fake);
  assert.deepStrictEqual([out.proposal.criterion, out.asks, fake.calls.length, fake.calls[0].schema.properties.criterion.enum], ['fare', 1, 1, criteria.KEYS]);
  fake = ask([{ criterion: 'walk', walkMaxM: 5, transferMax: null }]);
  out = await run('돈이 없어요', fake);
  assert.deepStrictEqual([out.proposal, out.failure, fake.calls.length], [null, 'AI의 답이 허용 범위를 벗어나서 버렸습니다', 1]);

  // AI가 답하지 못한 것은 "벗어난 답"이 아니다: 다시 묻지 않고, 기준을 지어내지 않는다.
  fake = ask([null]);
  out = await run('급해요', fake);
  assert.deepStrictEqual([out.proposal, out.failure, fake.calls.length], [null, 'AI가 답하지 못했습니다', 1]);
  // 기록에는 몇 번 물었는지와 정해 둔 기준을 썼는지가 남는다. 사정 글은 없다.
  const log = readLog(logFile);
  assert.deepStrictEqual([log[2].asks, log[2].fallback, log[2].noteLength], [2, true, 6]);
  assert.ok(!fs.readFileSync(logFile, 'utf8').includes('짐이'));
});

// ── 내 규칙 (코드만) ──

test('이유와 규칙의 짝은 코드에 정해 둔다. "그냥"은 규칙이 없다', () => {
  assert.deepStrictEqual(rules.REASONS.map((r) => [r.code, r.label]), [['transfers', '환승이 늘어서'], ['walk', '더 걸어야 해서'], ['fare', '더 비싸서'], ['familiar', '지금 길이 익숙해서'], ['none', '그냥']]);
  assert.deepStrictEqual(rules.RULE_OF, { transfers: 'noMoreTransfers', walk: 'noMoreWalk', fare: 'noPricier', familiar: 'minGain', none: null });
  assert.deepStrictEqual(Object.fromEntries(Object.entries(criteria.RULES).map(([k, v]) => [k, v.label])), {
    noMoreTransfers: '환승이 늘어나는 길은 제안하지 않기',
    noMoreWalk: '걷기가 늘어나는 길은 제안하지 않기',
    noPricier: '더 비싼 길은 제안하지 않기',
    minGain: '5분 넘게 빠를 때만 제안하기',
  });
  assert.deepStrictEqual([rules.NUM.windowDays, rules.NUM.needed, rules.NUM.quietDays, criteria.NUM.ruleGainMin], [7, 2, 7, 5]);
  for (const bad of ['', null, 'constructor', 'toString', 5]) assert.equal(rules.isReason(bad), false);
});

test('같은 이유로 7일 안에 두 번 거절하면 규칙을 물어본다. 있는 규칙과 최근에 거절한 규칙은 묻지 않는다', () => {
  const T = Date.parse('2026-12-01T09:00:00+09:00');
  let store = rules.memoryStore();
  assert.equal(rules.addRejection(store, 'transfers', T), null); // 한 번
  assert.equal(rules.addRejection(store, 'walk', T + 1000), null); // 다른 이유는 따로 센다
  assert.equal(rules.addRejection(store, 'transfers', T + 6 * DAY), 'noMoreTransfers'); // 7일 안에 두 번
  // 7일이 지난 거절은 세지 않는다.
  store = rules.memoryStore();
  rules.addRejection(store, 'fare', T);
  assert.equal(rules.addRejection(store, 'fare', T + 7 * DAY), null);
  assert.equal(rules.addRejection(store, 'fare', T + 8 * DAY), 'noPricier');
  // "그냥"은 몇 번을 거절해도 규칙이 없다. 모르는 이유는 받지 않는다.
  for (let i = 0; i < 4; i++) assert.equal(rules.addRejection(store, 'none', T + 8 * DAY + i), null);
  assert.equal(rules.addRejection(store, 'constructor', T), null);
  // 승인해서 생긴 규칙은 다시 묻지 않는다. 지우면 다시 두 번이 쌓여야 묻는다.
  assert.equal(rules.addRule(store, 'noPricier', T + 8 * DAY), true);
  assert.deepStrictEqual(rules.active(store), ['noPricier']);
  assert.equal(rules.addRejection(store, 'fare', T + 8 * DAY + 10), null);
  assert.equal(rules.addRejection(store, 'fare', T + 8 * DAY + 20), null);
  assert.equal(rules.removeRule(store, 'noPricier'), true);
  assert.equal(rules.removeRule(store, 'noPricier'), false);
  assert.equal(rules.addRejection(store, 'fare', T + 8 * DAY + 30), 'noPricier');
  // 규칙 제안을 거절하면 7일 동안 같은 규칙을 묻지 않는다. 다른 규칙은 묻는다.
  rules.decline(store, 'noPricier', T + 9 * DAY);
  assert.equal(rules.addRejection(store, 'fare', T + 10 * DAY), null);
  rules.addRejection(store, 'familiar', T + 10 * DAY);
  assert.equal(rules.addRejection(store, 'familiar', T + 10 * DAY + 1), 'minGain');
  assert.equal(rules.addRejection(store, 'fare', T + 15.9 * DAY), null);
  rules.addRejection(store, 'fare', T + 16.5 * DAY);
  assert.equal(rules.addRejection(store, 'fare', T + 16.6 * DAY), 'noPricier'); // 7일이 지나면 다시 묻는다
  assert.equal(rules.addRule(store, 'constructor', T), false);
});

test('규칙 파일: 모르는 규칙과 깨진 내용은 버리고, 재생용 저장소는 파일을 만들지 않는다', () => {
  const file = path.join(tmpDir(), 'my-rules.json');
  const store = rules.fileStore(file);
  assert.deepStrictEqual(store.read(), { rules: [], rejections: [], declined: [] }); // 파일이 없어도 된다
  rules.addRule(store, 'minGain', 1000);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).rules, [{ key: 'minGain', at: 1000 }]);
  fs.writeFileSync(file, JSON.stringify({ rules: [{ key: 'constructor', at: 1 }, { key: 'noPricier', at: 2 }, { key: 'noPricier', at: 3 }, null, { key: 'minGain' }], rejections: [{ reason: 'x', at: 1 }, { reason: 'fare', at: 5, note: '적은 글' }], declined: 'x', extra: 1 }));
  assert.deepStrictEqual(store.read(), { rules: [{ key: 'noPricier', at: 2 }], rejections: [{ reason: 'fare', at: 5 }], declined: [] }); // 글은 읽지도 않는다
  fs.writeFileSync(file, '{깨진 파일');
  assert.deepStrictEqual(rules.active(store), []);
  const memory = rules.memoryStore();
  rules.addRule(memory, 'noMoreWalk', 1);
  assert.deepStrictEqual(rules.active(memory), ['noMoreWalk']);
});

test('거르기는 lib/criteria.js 한 곳에서: 내 규칙은 지금 기준과 함께 적용되고, 뺀 길의 수를 센다', () => {
  const cur = route('지금 길', 30, 1, 500, 1650);
  const more = route('환승이 늘어남', 20, 2, 500, 1650);
  const walk = route('걷기가 늘어남', 22, 1, 700, 1650);
  const pricey = route('더 비쌈', 24, 1, 500, 1900);
  const unknown = route('요금 모름', 23, 1, 500, null);
  const five = route('딱 5분 빠름', 25, 1, 500, 1650);
  const six = route('6분 빠름', 24, 1, 400, 1650);
  const all = [cur, more, walk, pricey, unknown, five, six];
  const found = (mine, criterion = 'fast', routes = all) => criteria.candidates({ route: cur, setAtMin: 0 }, routes, 0, { criterion, walkMaxM: null, transferMax: null }, { rules: mine });
  const names = (f) => f.list.map((c) => c.route.label).sort();
  // 규칙이 없으면 전과 같다.
  assert.equal(found([]).ruled, 0);
  assert.equal(found([], 'fast', [cur, more, walk]).list.length, 2);
  const only = (mine, routes) => [names(found(mine, 'fast', routes)), found(mine, 'fast', routes).ruled];
  assert.deepStrictEqual(only(['noMoreTransfers'], [cur, more, six]), [['6분 빠름'], 1]);
  assert.deepStrictEqual(only(['noMoreWalk'], [cur, walk, six]), [['6분 빠름'], 1]);
  assert.deepStrictEqual(only(['noPricier'], [cur, pricey, unknown, six]), [['6분 빠름', '요금 모름'], 1]); // 요금을 모르는 길은 "더 비싼 길"이 아니다
  assert.deepStrictEqual(only(['minGain'], [cur, five, six]), [['6분 빠름'], 1]); // 5분 "넘게": 딱 5분은 뺀다
  // 여러 규칙을 함께 쓴다.
  assert.deepStrictEqual(only(['noMoreTransfers', 'noMoreWalk', 'noPricier', 'minGain'], all), [['6분 빠름', '요금 모름'], 4]); // 요금을 모르는 길(7분 빠름)은 어느 규칙에도 걸리지 않는다
  // 지금 기준과 함께: 기준이 이미 뺀 길은 규칙 때문에 뺀 길로 세지 않는다.
  const both = found(['noMoreWalk'], 'transfers', [cur, more, walk, six]);
  assert.deepStrictEqual([names(both), both.filtered, both.ruled], [['6분 빠름'], 1, 1]);
  // 모르는 규칙 이름은 무시한다.
  assert.equal(found(['constructor', 'x'], 'fast', [cur, more]).list.length, 1);
});

test('규칙 문장 Agent: AI는 문장만 쓴다. 맞지 않는 문장은 버리고 코드에 정해 둔 문장을 쓴다', async () => {
  const logFile = path.join(tmpDir(), 'agent.jsonl');
  const calls = [];
  const run = (output, key = 'noMoreTransfers') => ruleAgent.run({ key, mode: 'trip' }, { logFile, askAi: async (request) => { calls.push(request); return typeof output === 'function' ? output() : { ok: true, output }; } });
  let out = await run({ sentence: '갈아타는 횟수가 늘어나는 길은\n 앞으로 권하지 않을까요?' });
  assert.deepStrictEqual(out.proposal, { key: 'noMoreTransfers', text: '갈아타는 횟수가 늘어나는 길은 앞으로 권하지 않을까요?', byAi: true });
  // AI에게는 규칙의 글과 횟수만 간다.
  assert.deepStrictEqual(JSON.parse(calls[0].prompt), { 규칙: '환승이 늘어나는 길은 제안하지 않기', '같은 이유로 거절한 횟수': 2, 기간: '7일' });
  assert.deepStrictEqual(Object.keys(calls[0].schema.properties), ['sentence']);
  const ASK = '환승이 늘어나는 길은 앞으로 제안하지 않을까요?';
  for (const bad of [{ sentence: '규칙을 만들었습니다.' }, { sentence: `${'가'.repeat(70)}?` }, { sentence: '' }, { sentence: 5 }, { rule: 'noPricier', sentence: undefined }, null]) {
    out = await run(bad);
    assert.deepStrictEqual(out.proposal, { key: 'noMoreTransfers', text: ASK, byAi: false });
  }
  // AI가 다른 규칙을 말해도 규칙은 코드가 정한 그대로다.
  out = await run({ sentence: '더 비싼 길은 빼 드릴까요?', key: 'noPricier' });
  assert.equal(out.proposal.key, 'noMoreTransfers');
  assert.equal((await run(() => { throw new Error('x'); }, 'minGain')).proposal.text, '앞으로는 5분 넘게 빠를 때만 제안할까요?');
  assert.deepStrictEqual(readLog(logFile).slice(0, 2).map((r) => [r.kind, r.rule, r.byAi]), [['rule', 'noMoreTransfers', true], ['rule', 'noMoreTransfers', false]]);
});

// ── 서버 ──

test('서버: 칩 제한, 거절에서 배우기, 먼저 말 걸기', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const base = `http://${app.HOST}:${app.server.address().port}`;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  let aiCalls = [];
  let clock = Date.parse('2026-12-23T18:00:00+09:00');
  let answers = {};
  const post = async (url, body = {}) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const state = async (mode) => (await fetch(`${base}/api/trip/state?mode=${mode}`)).json();
  // 가짜 AI: 무엇을 묻는지(스키마)에 따라 답한다. sentence: 규칙 문장 / criterion: 오늘 사정 / choice: 길 고르기
  const reset = (next = {}) => {
    const dir = tmpDir();
    app.resetTrip('replay');
    app.resetTrip('live');
    Object.assign(app.deps, { outputDir: dir, placesFile: path.join(dir, 'places.json'), homeFile: path.join(dir, 'home.json'), rulesFile: path.join(dir, 'my-rules.json'), agentTimeoutMs: 2000 });
    clock = Date.parse('2026-12-23T18:00:00+09:00');
    app.deps.now = () => clock;
    aiCalls = [];
    answers = { choice: [{ choice: 'A', reason: '더 빨라서' }], sentence: [{ sentence: '이런 길은 앞으로 제안하지 않을까요?' }], criterion: [], ...next };
    const used = { choice: 0, sentence: 0, criterion: 0 };
    app.deps.askAi = async (request) => {
      const kind = ['sentence', 'criterion', 'choice'].find((k) => Object.hasOwn(request.schema.properties, k));
      aiCalls.push({ kind, request });
      const list = answers[kind];
      const output = list[Math.min(used[kind]++, list.length - 1)];
      await new Promise((resolve) => setTimeout(resolve, 5));
      return output ? { ok: true, output } : { ok: false };
    };
    return dir;
  };
  const R = 'trip-replay';
  const waitFor = async (mode, done) => {
    for (let i = 0; i < 400; i++) {
      const view = await state(mode);
      if (done(view)) return view;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('끝나지 않았습니다');
  };
  const agentDone = (mode) => waitFor(mode, (v) => v.agent && v.agent.status === 'done');
  const askDone = (mode) => waitFor(mode, (v) => v.prefs && v.prefs.ask && v.prefs.ask.status === 'done');
  const ruleDone = (mode) => waitFor(mode, (v) => v.prefs && v.prefs.ruleAsk && v.prefs.ruleAsk.status === 'done');
  const approvals = () => readLog(path.join(app.deps.outputDir, 'approvals.jsonl'));
  const startReplay = async () => {
    await post('/api/trip/search', { mode: R, q: '아무거나' });
    return (await post('/api/trip/choose', { mode: R, id: 0 })).body;
  };
  const practice = async () => {
    assert.equal((await post('/api/trip/replay/practice', { mode: R })).status, 200);
    return agentDone(R);
  };
  const reject = (mode, view) => post('/api/decision', { mode, proposalId: view.agent.id, decision: 'rejected' });
  const why = (mode, view, reason) => post('/api/trip/reject-reason', { mode, proposalId: view.agent.id, reason });
  // 실시간: 가짜 길을 차례로 돌려준다. 50m 넘게 움직일 때마다 다음 답.
  const live = async (lists) => {
    let n = 0;
    app.deps.searchRoutes = async () => ({ routes: lists[Math.min(n++, lists.length - 1)], source: 'api', usage: { count: n, limit: 25 } });
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    let lat = 10;
    const move = async () => {
      clock += 4 * 60 * 1000;
      lat += 0.002;
      return (await post('/api/trip/position', { mode: 'trip', lat, lng: 20 })).body;
    };
    return { first: (await post('/api/trip/position', { mode: 'trip', lat, lng: 20 })).body, move };
  };

  await t.test('칩으로 고른 사정은 그 칩의 기준만 제안된다. 두 번 벗어나면 첫 번째 기준이고, 그래도 승인을 받아야 한다', async () => {
    reset({ criterion: [{ criterion: 'walk', walkMaxM: 200, transferMax: 0 }] }); // "급해요"에 걷기 적게를 답하는 AI
    await startReplay();
    await post('/api/trip/situation', { mode: R, note: '급해요' });
    const asked = await askDone(R);
    assert.equal(asked.prefs.ask.text, '이렇게 이해했어요: 빠르게. 오늘만 이 기준으로 찾을까요?');
    assert.equal(asked.prefs.ask.note, 'AI의 답이 이 사정에 고를 수 있는 기준을 벗어나서, 정해 둔 기준을 썼습니다.');
    assert.equal(aiCalls.filter((c) => c.kind === 'criterion').length, 2); // 한 번만 다시 물었다
    assert.equal(asked.prefs.today, ''); // 아직 제안일 뿐이다
    assert.equal((await post('/api/plan/change', { mode: R, proposalId: asked.prefs.ask.id })).status, 403);
    await post('/api/decision', { mode: R, proposalId: asked.prefs.ask.id, decision: 'approved' });
    assert.equal((await state(R)).prefs.today, '오늘 기준: 빠르게');
    // 직접 쓴 사정은 제한이 없다.
    await post('/api/trip/situation', { mode: R, note: '급하지만 걷기는 싫어요' });
    const free = await askDone(R);
    assert.deepStrictEqual([free.prefs.ask.text, free.prefs.ask.note], ['이렇게 이해했어요: 걷기 적게 · 걷기 200m 이하 · 환승 0번 이하. 오늘만 이 기준으로 찾을까요?', '']);
  });

  await t.test('재생의 거절 연습: 거절 → 이유 → 두 번째 거절 → 규칙 제안 → 승인. 재생의 규칙은 메모리에만 있다', async () => {
    reset({ sentence: [{ sentence: '더 비싼 길은 앞으로 권하지 않을까요?' }] });
    assert.equal((await post('/api/trip/replay/practice', { mode: R })).status, 400); // 목적지를 먼저 고른다
    const first = await startReplay();
    assert.deepStrictEqual(first.prefs.rules, []);
    // 연습 버튼: 마지막 상황(급행버스가 생김)에서 Agent의 제안을 받는다.
    let view = await practice();
    assert.deepStrictEqual([view.replay.step, view.card.headline, view.agent.proposal.label, view.agent.reasons, view.agent.ruled], ['4/4', '가상마을역까지 24분', '버스 900번', null, '']);
    // 보던 제안을 결정하기 전에는 연습 버튼을 다시 눌러도 그대로다.
    assert.equal((await post('/api/trip/replay/practice', { mode: R })).body.agent.id, view.agent.id);
    // 거절하기 전에는 이유를 받지 않는다.
    assert.equal((await why(R, view, 'fare')).status, 404);
    await reject(R, view);
    const rejected = await state(R);
    assert.deepStrictEqual(rejected.agent.reasons.map((r) => r.label), ['환승이 늘어서', '더 걸어야 해서', '더 비싸서', '지금 길이 익숙해서', '그냥']);
    for (const bad of ['', 'constructor', '비싸서요', null]) assert.equal((await why(R, view, bad)).status, 400);
    assert.equal((await post('/api/trip/reject-reason', { mode: R, proposalId: 'x', reason: 'fare' })).status, 404);
    const once = (await why(R, view, 'fare')).body;
    assert.deepStrictEqual([once.agent.reasons, once.agent.reason, once.prefs.ruleAsk], [null, '더 비싸서', null]); // 한 번으로는 묻지 않는다
    assert.equal((await why(R, view, 'fare')).status, 409); // 이유는 한 번만
    // 승인 기록에는 이유의 코드만 남는다.
    assert.deepStrictEqual(approvals().map((r) => [r.kind, r.decision || r.reason]), [['decision', 'rejected'], ['reason', 'fare']]);
    assert.deepStrictEqual(Object.keys(approvals()[1]).sort(), ['kind', 'mode', 'proposalId', 'reason', 'time']);

    // 두 번째 거절, 같은 이유: Agent가 규칙을 제안한다. 문장은 AI가, 규칙은 코드가 정한다.
    view = await practice();
    await reject(R, view);
    await why(R, view, 'fare');
    const asked = await ruleDone(R);
    assert.deepStrictEqual([asked.prefs.ruleAsk.text, asked.prefs.ruleAsk.rule, asked.prefs.ruleAsk.decision], ['더 비싼 길은 앞으로 권하지 않을까요?', '규칙: 더 비싼 길은 제안하지 않기'.replace('규칙: ', ''), null]);
    assert.deepStrictEqual(JSON.parse(aiCalls.find((c) => c.kind === 'sentence').request.prompt).규칙, '더 비싼 길은 제안하지 않기');
    // 승인 전에는 규칙이 없다. 승인 없이 바꾸려고 하면 서버가 막고 기록한다.
    assert.deepStrictEqual(asked.prefs.rules, []);
    assert.equal((await post('/api/plan/change', { mode: R, proposalId: asked.prefs.ruleAsk.id })).status, 403);
    assert.deepStrictEqual((await state(R)).prefs.rules, []);
    assert.equal(approvals().at(-1).kind, 'refused');
    // 승인하면 생기고, 승인과 변경이 차례로 기록된다.
    assert.equal((await post('/api/decision', { mode: R, proposalId: asked.prefs.ruleAsk.id, decision: 'approved' })).status, 200);
    const after = await state(R);
    assert.deepStrictEqual(after.prefs.rules, [{ key: 'noPricier', label: '더 비싼 길은 제안하지 않기' }]);
    assert.equal(after.prefs.ruleAsk.decision, 'approved');
    const tail = approvals().slice(-2);
    assert.deepStrictEqual(tail.map((r) => [r.kind, r.decision]), [['decision', 'approved'], ['changed', undefined]]);
    assert.deepStrictEqual([tail[1].from, tail[1].to], [{ rules: [] }, { rules: ['더 비싼 길은 제안하지 않기'] }]);
    assert.equal(fs.existsSync(app.deps.rulesFile), false); // 재생은 실제 규칙 파일을 건드리지 않는다

    // 규칙이 지금 기준과 함께 적용된다: 더 비싼 900번은 AI에게 가지 않고, 제안 카드에 뺀 길의 수가 나온다.
    const ruled = await agentDone(R);
    const sent = JSON.parse(aiCalls.filter((c) => c.kind === 'choice').at(-1).request.prompt).후보.map((c) => c.노선);
    assert.deepStrictEqual(sent, ['버스 12번 → 지하철 가상 2호선 → 버스 3번']);
    assert.equal(ruled.agent.ruled, '내 규칙 때문에 길 1개를 뺐습니다');
    // "내 규칙"에서 지우면 다시 900번이 후보가 된다. 지운 것은 사람이 한 일로 기록된다.
    assert.equal((await post('/api/trip/rules/remove', { mode: R, key: 'constructor' })).status, 400);
    const removed = (await post('/api/trip/rules/remove', { mode: R, key: 'noPricier' })).body;
    assert.deepStrictEqual(removed.prefs.rules, []);
    assert.deepStrictEqual([approvals().at(-1).kind, approvals().at(-1).by, approvals().at(-1).rule], ['rule-removed', '사람이 지움', '더 비싼 길은 제안하지 않기']);
    const again = await agentDone(R);
    assert.equal(again.agent.ruled, '');
    assert.ok(JSON.parse(aiCalls.filter((c) => c.kind === 'choice').at(-1).request.prompt).후보.some((c) => c.노선 === '버스 900번'));
  });

  await t.test('재생을 처음부터 다시 하거나 목적지를 바꾸면 연습으로 만든 규칙은 사라진다 (시연 흐름에 섞이지 않는다)', async () => {
    reset();
    await startReplay();
    for (let i = 0; i < 2; i++) {
      const view = await practice();
      await reject(R, view);
      await why(R, view, 'fare');
    }
    const asked = await ruleDone(R);
    await post('/api/decision', { mode: R, proposalId: asked.prefs.ruleAsk.id, decision: 'approved' });
    assert.equal((await state(R)).prefs.rules.length, 1);
    await agentDone(R);
    await post('/api/trip/reset', { mode: R });
    const fresh = await startReplay();
    assert.deepStrictEqual(fresh.prefs.rules, []);
    // 시연 흐름의 마지막 장면: 900번이 그대로 제안된다.
    for (let i = 0; i < 3; i++) await post('/api/trip/replay/next', { mode: R });
    assert.equal((await agentDone(R)).agent.proposal.label, '버스 900번');
  });

  await t.test('실시간: 승인한 규칙은 data/private 자리의 파일에 저장되고 다음 제안부터 적용된다. 거절하면 7일 동안 다시 묻지 않는다', async () => {
    reset();
    const cur = route('버스 1번', 40, 0, 300);
    const more = (n) => route(`버스 ${n}번 → 버스 9번`, 30, 1, 300);
    const { move } = await live([[cur], [cur, more(2)], [cur, more(3)], [cur, more(4)], [cur, more(5)], [cur, more(6)], [cur, more(7), route('버스 8번', 33, 0, 300)]]);
    const rejectWith = async (reason) => {
      await move();
      const view = await agentDone('trip');
      await reject('trip', view);
      return (await why('trip', view, reason)).body;
    };
    assert.equal((await rejectWith('transfers')).prefs.ruleAsk, null);
    assert.equal((await rejectWith('none')).prefs.ruleAsk, null);
    assert.notEqual((await rejectWith('transfers')).prefs.ruleAsk, null);
    let asked = await ruleDone('trip');
    assert.equal(asked.prefs.ruleAsk.rule, '환승이 늘어나는 길은 제안하지 않기');
    // 규칙 제안을 거절: 규칙은 생기지 않고, 같은 이유로 또 거절해도 7일 동안 묻지 않는다.
    await post('/api/decision', { mode: 'trip', proposalId: asked.prefs.ruleAsk.id, decision: 'rejected' });
    assert.deepStrictEqual((await state('trip')).prefs.rules, []);
    assert.equal((await post('/api/plan/change', { mode: 'trip', proposalId: asked.prefs.ruleAsk.id })).status, 403); // 거절한 것은 뒤집을 수 없다
    const quiet = await rejectWith('transfers');
    assert.equal(quiet.prefs.ruleAsk.decision, 'rejected'); // 새로 묻지 않았다(보이는 것은 방금 거절한 그 제안)
    assert.equal(quiet.prefs.ruleAsk.id, asked.prefs.ruleAsk.id);
    // 7일이 지나고 다시 두 번 거절하면 묻는다. 승인하면 파일에 저장된다.
    clock += 8 * DAY;
    assert.equal((await rejectWith('transfers')).prefs.ruleAsk.id, asked.prefs.ruleAsk.id);
    await rejectWith('transfers');
    asked = await waitFor('trip', (v) => v.prefs.ruleAsk && v.prefs.ruleAsk.status === 'done' && !v.prefs.ruleAsk.decision);
    assert.equal(fs.existsSync(app.deps.rulesFile) && JSON.parse(fs.readFileSync(app.deps.rulesFile, 'utf8')).rules.length, 0);
    await post('/api/decision', { mode: 'trip', proposalId: asked.prefs.ruleAsk.id, decision: 'approved' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(app.deps.rulesFile, 'utf8')).rules.map((r) => r.key), ['noMoreTransfers']);
    assert.ok(!fs.readFileSync(app.deps.rulesFile, 'utf8').includes('버스')); // 규칙 파일에 길 이름은 없다
    // 다음에 찾은 길: 환승이 늘어나는 길은 빠지고, 환승이 그대로인 길만 Agent에게 간다.
    await move();
    const view = await agentDone('trip');
    assert.deepStrictEqual(JSON.parse(aiCalls.filter((c) => c.kind === 'choice').at(-1).request.prompt).후보.map((c) => c.노선), ['버스 8번']);
    assert.equal(view.agent.ruled, '내 규칙 때문에 길 1개를 뺐습니다');
    // 재생 화면에는 실시간의 규칙이 보이지 않는다.
    assert.deepStrictEqual((await startReplay()).prefs.rules, []);
  });

  await t.test('남은 후보가 규칙 때문에 모두 빠지면 Agent는 돌지 않고, 기준 아래에 뺀 길의 수를 적는다', async () => {
    reset();
    fs.writeFileSync(app.deps.rulesFile, JSON.stringify({ rules: [{ key: 'minGain', at: clock }] }));
    const cur = route('버스 1번', 40, 0, 300);
    const { first, move } = await live([[cur], [cur, route('버스 2번', 35, 0, 300)]]);
    assert.deepStrictEqual(first.prefs.rules, [{ key: 'minGain', label: '5분 넘게 빠를 때만 제안하기' }]);
    const moved = await move();
    assert.deepStrictEqual([moved.agent, moved.ruled, moved.notices], [undefined, '내 규칙 때문에 길 1개를 뺐습니다', []]);
    assert.equal(aiCalls.length, 0);
  });

  await t.test('먼저 말 걸기: 새 제안은 한 번호로 한 번만 알리고, 글에 이름이 없다. 결정하면 사라진다', async () => {
    reset();
    const first = await startReplay();
    assert.deepStrictEqual(first.notices, []);
    for (let i = 0; i < 3; i++) await post('/api/trip/replay/next', { mode: R });
    assert.deepStrictEqual((await state(R)).notices, []); // Agent가 도는 동안에는 아직 알리지 않는다
    const view = await agentDone(R);
    assert.deepStrictEqual(view.notices, [{ id: `proposal:${view.agent.id}`, kind: 'proposal', text: '더 빠른 길을 찾았어요. 확인해 주세요.' }]);
    assert.deepStrictEqual((await state(R)).notices, view.notices); // 다시 물어도 같은 번호다(화면이 한 번만 알린다)
    for (const name of ['가상', '900', '버스', '역']) assert.ok(!view.notices[0].text.includes(name));
    // "30분 동안 조용히": 알릴 일을 보내지 않는다. 제안 카드는 그대로 있다.
    const quiet = (await post('/api/trip/quiet', { mode: R, on: true })).body;
    assert.deepStrictEqual([quiet.notices, quiet.quiet, quiet.agent.id], [[], '18:30까지 조용히 하는 중', view.agent.id]);
    clock += 29 * 60 * 1000;
    assert.deepStrictEqual((await state(R)).notices, []);
    clock += 60 * 1000;
    const back = await state(R);
    assert.deepStrictEqual([back.notices.length, back.quiet], [1, undefined]);
    await post('/api/trip/quiet', { mode: R, on: true });
    assert.equal((await post('/api/trip/quiet', { mode: R, on: false })).body.notices.length, 1); // "다시 알리기"
    // 알림으로는 승인할 수 없다: 알릴 일에는 글뿐이고, 승인은 화면의 제안 번호로만 한다.
    assert.deepStrictEqual(Object.keys(view.notices[0]), ['id', 'kind', 'text']);
    await post('/api/decision', { mode: R, proposalId: view.agent.id, decision: 'approved' });
    assert.deepStrictEqual((await state(R)).notices, []);
  });

  await t.test('먼저 말 걸기: 약속 시각이 빠듯함·늦음으로 바뀌면 알린다. 내가 방금 정한 것은 알리지 않는다', async () => {
    reset();
    const { move } = await live([[route('버스 1번', 30, 0, 300)], [route('버스 1번', 52, 0, 300)], [route('버스 1번', 70, 0, 300)], [route('버스 1번', 20, 0, 300)]]);
    // 18:00에 1시간 뒤(19:00)로 정한다. 30분 길이라 여유 있음.
    const set = (await post('/api/trip/deadline', { mode: 'trip', choice: 'in60' })).body;
    assert.deepStrictEqual([set.card.deadline.text, set.notices], ['19:00까지 · 여유 있음', []]);
    const tight = await move(); // 18:04 + 52분 = 18:56
    assert.equal(tight.card.deadline.text, '19:00까지 · 빠듯함');
    assert.deepStrictEqual(tight.notices.map((n) => [n.kind, n.text]), [['deadline', '약속 시각이 빠듯해졌어요. 확인해 주세요.']]);
    assert.equal((await state('trip')).notices[0].id, tight.notices[0].id);
    const late = await move(); // 18:08 + 70분
    assert.deepStrictEqual(late.notices.map((n) => n.text), ['약속 시각에 늦을 것 같아요. 확인해 주세요.']);
    assert.notEqual(late.notices[0].id, tight.notices[0].id); // 바뀐 것은 새 알림이다
    assert.deepStrictEqual((await move()).notices, []); // 다시 여유가 생기면 사라진다
    // 내가 직접 빠듯한 시각을 골랐을 때는 화면에 바로 보이므로 알리지 않는다.
    const mine = (await post('/api/trip/deadline', { mode: 'trip', choice: 'in30' })).body;
    assert.deepStrictEqual([mine.card.deadline.status, mine.notices], ['tight', []]);
  });

  await t.test('먼저 말 걸기: 막차 경고가 생기면 알린다', async () => {
    reset();
    clock = Date.parse('2026-12-23T22:00:00+09:00');
    const { first, move } = await live([[route('버스 1번', 30, 0, 300)], [route('버스 1번', 30, 0, 300)]]);
    assert.deepStrictEqual(first.notices, []);
    clock = Date.parse('2026-12-23T23:40:00+09:00');
    const night = await move();
    assert.equal(night.card.warning, '지금은 막차가 끊겼을 수 있어요. 운행 시간을 확인하세요.');
    assert.deepStrictEqual(night.notices.map((n) => [n.kind, n.text]), [['lastride', '막차가 끊겼을 수 있어요. 운행 시간을 확인해 주세요.']]);
  });

  await t.test('서비스 워커는 알림만 다룬다: 파일을 저장하지 않고 요청을 가로채지 않는다. 알림에는 승인 버튼이 없다', async () => {
    const res = await fetch(`${base}/sw.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const code = (await res.text()).split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    for (const banned of ["'fetch'", 'caches', 'importScripts', 'actions', '/api/']) assert.ok(!code.includes(banned), banned);
    assert.match(code, /notificationclick/);
    // 화면: 권한은 "알림 켜기"를 눌렀을 때만 묻고, 알림에는 서버가 보낸 글만 넣는다.
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.equal(appJs.split('requestPermission').length - 1, 1);
    assert.match(appJs, /async function enableNotify\(\) \{[\s\S]*?requestPermission\(\)[\s\S]*?\n\}/);
    assert.match(appJs, /\$\('btn-notify'\)\.addEventListener\('click', enableNotify\)/);
    assert.ok(!appJs.includes('innerHTML'));
    assert.match(appJs, /const options = \{ body: n\.text, tag: n\.id, icon: '\/icons\/icon-192\.png' \};/);
  });
});
