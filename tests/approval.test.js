'use strict';
// 승인 코드(lib/approval.js)와, 서버가 그 코드를 거쳐서만 계획을 바꾸는지 시험한다.
// AI는 부르지 않는다. 가짜 응답을 쓴다. 기록은 임시 폴더에 남긴다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const approval = require('../lib/approval');
const app = require('../server');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

const from = { routeNo: '101', busAtMin: 525 };
const to = { routeNo: '202', busAtMin: 512 };

test('승인 기록이 있으면 계획을 바꾸고, 결정과 변경이 기록된다', () => {
  const logFile = path.join(tmpDir(), 'approvals.jsonl');
  approval.record({ proposalId: 'p1', decision: 'approved', mode: 'replay', from, to }, { logFile });
  assert.deepStrictEqual(approval.changePlan({ proposalId: 'p1', mode: 'replay', from, to }, { logFile }), to);
  assert.deepStrictEqual(readLog(logFile).map((r) => r.kind), ['decision', 'changed']);
});

test('거절했거나 승인 기록이 없으면 계획을 바꾸지 않고, 거절한 사실을 남긴다', () => {
  const logFile = path.join(tmpDir(), 'approvals.jsonl');
  approval.record({ proposalId: 'p1', decision: 'rejected', mode: 'replay', from, to }, { logFile });
  assert.throws(() => approval.changePlan({ proposalId: 'p1', mode: 'replay', from, to }, { logFile }), { code: 'APPROVAL_REQUIRED' });
  assert.throws(() => approval.changePlan({ proposalId: 'p2', mode: 'replay', from, to }, { logFile }), { code: 'APPROVAL_REQUIRED' });
  assert.throws(() => approval.changePlan({ mode: 'replay', from, to }, { logFile }), { code: 'APPROVAL_REQUIRED' });
  assert.deepStrictEqual(readLog(logFile).map((r) => r.kind), ['decision', 'refused', 'refused', 'refused']);
});

test('한 제안에는 처음 한 번의 결정만 받는다', () => {
  const logFile = path.join(tmpDir(), 'approvals.jsonl');
  approval.record({ proposalId: 'p1', decision: 'rejected', mode: 'replay', from, to }, { logFile });
  assert.throws(() => approval.record({ proposalId: 'p1', decision: 'approved', mode: 'replay', from, to }, { logFile }), { code: 'ALREADY_DECIDED' });
  assert.throws(() => approval.record({ proposalId: 'p3', decision: 'maybe', mode: 'replay', from, to }, { logFile }), { code: 'BAD_REQUEST' });
  assert.throws(() => approval.changePlan({ proposalId: 'p1', mode: 'replay', from, to }, { logFile }), { code: 'APPROVAL_REQUIRED' });
});

// ── 서버를 거친 시험 (재생 모드만 쓴다) ──

const LATE = '101번이 늦어져요. 이대로면 9:05 도착';
const GOOD_AI = [
  { action: '도구', tool: '버스별 도착 계산', reason: '버스마다 도착 시각을 보려고' },
  { action: '제안', routeNo: '202', reason: '여유 있게 나가도 9시 전에 도착해서', rejected: [{ routeNo: '303', reason: '지금 바로 뛰어야 해서' }] },
];

test('서버', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const base = `http://${app.HOST}:${app.server.address().port}`;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  let aiCalls = 0;
  const get = async () => (await fetch(`${base}/api/state?mode=replay`)).json();
  const post = async (url, body) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  // 처음 상황으로 돌리고, 가짜 AI 응답과 새 기록 폴더를 끼운다.
  const reset = (outputs) => {
    app.state.replayIndex = 0;
    app.state.replayPlan = null;
    app.state.agent.replay = null;
    app.deps.outputDir = tmpDir();
    aiCalls = 0;
    app.deps.askAi = async () => {
      const output = outputs[Math.min(aiCalls, outputs.length - 1)];
      aiCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return output ? { ok: true, output } : { ok: false, reason: 'AI가 답하지 못했습니다' };
    };
  };
  const waitDone = async () => {
    for (let i = 0; i < 200; i++) {
      const view = await get();
      if (view.agent && view.agent.status === 'done') return view;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Agent가 끝나지 않았습니다');
  };
  // 평소 아침 → 101번이 늦어진 상황으로 넘어가서, Agent가 끝날 때까지 기다린다.
  const untilProposal = async () => {
    await get();
    await post('/api/replay/next', {});
    return waitDone();
  };
  const approvals = () => readLog(path.join(app.deps.outputDir, 'approvals.jsonl'));

  await t.test('늦어지면 큰 글씨가 바뀌고, 여러 번 불러도 Agent는 한 번만 돈다', async () => {
    reset(GOOD_AI);
    const first = await get();
    assert.equal(first.headline, '8:10에 나가세요 · 101번 · 강의실 8:40 도착 예상');
    assert.equal(first.agent, undefined); // 평소에는 Agent가 돌지 않는다

    const next = await post('/api/replay/next', {});
    assert.equal(next.body.headline, LATE);
    assert.equal(next.body.agent.status, 'running');
    const views = await Promise.all([get(), get(), get(), get(), get()]);
    assert.deepStrictEqual([...new Set(views.map((v) => v.agent.id))], [next.body.agent.id]);

    const done = await waitDone();
    assert.equal(done.agent.status, 'done');
    await get();
    await get();
    assert.equal(aiCalls, 2); // 도구 한 번 + 제안 한 번, 그 뒤로는 더 부르지 않는다
    assert.deepStrictEqual(done.agent.steps, [{ tool: '버스별 도착 계산', reason: '버스마다 도착 시각을 보려고' }]);
    assert.equal(done.agent.proposal.routeNo, '202');
    assert.equal(done.agent.proposal.classAt, '8:55');
    assert.equal(done.headline, LATE); // 제안만으로는 계획이 바뀌지 않는다
    const log = readLog(path.join(app.deps.outputDir, 'agent.jsonl'));
    assert.deepStrictEqual(log.map((r) => r.kind), ['tool', 'proposal']);
  });

  await t.test('승인하면 계획이 새 버스로 바뀐다', async () => {
    reset(GOOD_AI);
    const view = await untilProposal();
    const res = await post('/api/decision', { mode: 'replay', proposalId: view.agent.id, decision: 'approved' });
    assert.equal(res.status, 200);
    const after = await get();
    assert.equal(after.headline, '8:22에 나가세요 · 202번 · 강의실 8:55 도착 예상');
    assert.equal(after.agent.decision, 'approved');
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['decision', 'changed']);
    // 버튼을 또 눌러도 받지 않는다.
    const again = await post('/api/decision', { mode: 'replay', proposalId: view.agent.id, decision: 'rejected' });
    assert.equal(again.status, 409);
    assert.equal((await get()).headline, after.headline);
  });

  await t.test('거절하면 계획이 그대로이고, Agent를 다시 돌리지 않는다', async () => {
    reset(GOOD_AI);
    const view = await untilProposal();
    const res = await post('/api/decision', { mode: 'replay', proposalId: view.agent.id, decision: 'rejected' });
    assert.equal(res.status, 200);
    const after = await get();
    assert.equal(after.headline, LATE);
    assert.equal(after.agent.decision, 'rejected');
    assert.equal(app.state.replayPlan.routeNo, '101');
    assert.equal(aiCalls, 2);
    // 거절한 뒤에 바꾸려고 해도 서버가 거절한다.
    const change = await post('/api/plan/change', { mode: 'replay', proposalId: view.agent.id });
    assert.equal(change.status, 403);
    assert.equal(app.state.replayPlan.routeNo, '101');
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['decision', 'refused']);
  });

  await t.test('승인 없이 계획을 바꾸려는 요청은 거절한다', async () => {
    reset(GOOD_AI);
    const view = await untilProposal();
    const change = await post('/api/plan/change', { mode: 'replay', proposalId: view.agent.id });
    assert.equal(change.status, 403);
    assert.equal((await post('/api/plan/change', { mode: 'replay', proposalId: 'made-up' })).status, 403);
    assert.equal((await post('/api/plan/change', { mode: 'replay' })).status, 403);
    assert.equal((await get()).headline, LATE);
    assert.equal(app.state.replayPlan.routeNo, '101');
    assert.deepStrictEqual(approvals().map((r) => r.kind), ['refused', 'refused', 'refused']);
  });

  await t.test('AI가 실패해도 코드가 고른 버스를 보여 주고, 이때도 승인을 받아야 바뀐다', async () => {
    reset([null]);
    const view = await untilProposal();
    assert.equal(view.agent.proposal.byAi, false);
    assert.equal(view.agent.proposal.routeNo, '202');
    assert.equal(view.headline, LATE);
    await post('/api/decision', { mode: 'replay', proposalId: view.agent.id, decision: 'approved' });
    assert.equal((await get()).headline, '8:22에 나가세요 · 202번 · 강의실 8:55 도착 예상');
  });

  await t.test('이상한 값: 걷는 시간에 고를 수 없는 값을 보내면 받지 않는다', async () => {
    // 모두 값 검사에서 걸러지므로 내 경로 설정 파일은 읽지도 쓰지도 않는다.
    for (const bad of [{ field: 'walkToStopMin', minutes: 7 }, { field: 'walkToStopMin', minutes: '5' }, { field: 'walkToClassMin', minutes: -3 }, { field: 'marginMin', minutes: 5 }, { field: 'arriveBy', minutes: 10 }, {}]) {
      const res = await post('/api/settings', bad);
      assert.equal(res.status, 400);
      assert.deepStrictEqual(res.body, { ok: false, text: '고를 수 없는 값입니다.' });
    }
  });

  await t.test('AI가 "불가"인 버스를 제안하면 받지 않고 코드가 고른 버스를 보여 준다', async () => {
    reset([{ action: '제안', routeNo: '101', reason: '원래 타던 버스라서' }]);
    const view = await untilProposal();
    assert.equal(view.agent.proposal.byAi, false);
    assert.equal(view.agent.proposal.routeNo, '202');
    assert.match(view.agent.failure, /"불가"인 101번/);
  });
});
