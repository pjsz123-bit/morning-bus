'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agent = require('../lib/agent');
const plan = require('../lib/plan');

// 가상 자료의 두 번째 상황: 101번 "불가", 202번 "가능", 303번 "여유 부족"
const replay = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'replay.json'), 'utf8'));
const snapshot = agent.replaySnapshot(replay, 1);
const planned = { routeNo: '101', busAtMin: plan.toMin('08:45') };

const tmpLog = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-')), 'agent.jsonl');
const readLog = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

// 가짜 AI: 정해 둔 응답을 차례로 돌려주고, 받은 요청을 calls에 모은다.
function fakeAi(outputs) {
  const calls = [];
  const askAi = async (request) => {
    calls.push(request);
    const next = outputs[Math.min(calls.length - 1, outputs.length - 1)];
    return typeof next === 'function' ? next() : next;
  };
  return { askAi, calls };
}
const tool = (name) => ({ ok: true, output: { action: '도구', tool: name, reason: `${name}이 필요해서` } });
const propose = (routeNo, extra = {}) => ({ ok: true, output: { action: '제안', routeNo, reason: '고른 이유', ...extra } });

test('도구를 고르면 코드가 실행하고, AI의 제안을 받는다', async () => {
  const logFile = tmpLog();
  const { askAi, calls } = fakeAi([
    tool('버스별 도착 계산'),
    propose('202', { busAt: '8:32', rejected: [{ routeNo: '303', reason: '지금 바로 뛰어야 해서' }, { routeNo: '101', reason: '9시를 넘겨서' }] }),
  ]);
  const seen = [];
  const result = await agent.run({ snapshot, planned, mode: 'replay' }, { askAi, logFile, onStep: (s) => seen.push(s.tool) });

  assert.equal(result.failure, null);
  assert.equal(result.proposal.byAi, true);
  assert.equal(result.proposal.routeNo, '202');
  assert.equal(result.proposal.option.classAt, '08:55');
  assert.deepStrictEqual(result.proposal.rejected.map((r) => r.routeNo), ['303', '101']);
  assert.deepStrictEqual(seen, ['버스별 도착 계산']);
  // 두 번째로 물을 때 첫 도구의 결과(코드가 계산한 값)가 들어 있다.
  assert.match(calls[1].prompt, /"강의실 도착": "8:55"/);

  // 기록: 도구 이름, 이유, 결과, 걸린 시간
  const log = readLog(logFile);
  assert.deepStrictEqual(log.map((r) => r.kind), ['tool', 'proposal']);
  assert.equal(log[0].tool, '버스별 도착 계산');
  assert.equal(log[0].reason, '버스별 도착 계산이 필요해서');
  assert.equal(typeof log[0].ms, 'number');
  assert.equal(log[0].result['버스'].length, 3);
  assert.equal(log[1].routeNo, '202');
});

test('정보가 충분하면 도구를 3번 다 쓰지 않고 바로 제안할 수 있다', async () => {
  const one = fakeAi([tool('버스별 도착 계산'), propose('303')]);
  const first = await agent.run({ snapshot, planned }, { askAi: one.askAi, logFile: tmpLog() });
  assert.equal(first.steps.length, 1);
  assert.equal(first.proposal.byAi, true);
  assert.equal(first.proposal.routeNo, '303'); // "여유 부족"도 받을 수 있다

  const zero = fakeAi([propose('202')]);
  const second = await agent.run({ snapshot, planned }, { askAi: zero.askAi, logFile: tmpLog() });
  assert.equal(second.steps.length, 0);
  assert.equal(zero.calls.length, 1);
  assert.equal(second.proposal.byAi, true);
});

test('도구는 최대 3번이다. 네 번째로 물을 때는 제안만 할 수 있다', async () => {
  const { askAi, calls } = fakeAi([tool('도착 정보 조회'), tool('노선 확인'), tool('버스별 도착 계산'), tool('도착 정보 조회')]);
  const result = await agent.run({ snapshot, planned }, { askAi, logFile: tmpLog() });
  assert.equal(result.steps.length, 3);
  assert.equal(calls.length, 4);
  assert.deepStrictEqual(calls[2].schema.properties.action.enum, ['도구', '제안']);
  assert.deepStrictEqual(calls[3].schema.properties.action.enum, ['제안']);
  // 그래도 도구를 또 고르면 받지 않고 코드가 고른다.
  assert.equal(result.proposal.byAi, false);
  assert.match(result.failure, /3번 넘게/);
});

test('AI가 실패하면 코드가 고른 버스를 "AI 제안 없음"으로 돌려준다', async () => {
  const logFile = tmpLog();
  const { askAi } = fakeAi([{ ok: false, reason: 'AI 응답이 JSON 형식이 아닙니다' }]);
  const result = await agent.run({ snapshot, planned }, { askAi, logFile });
  assert.equal(result.proposal.byAi, false);
  assert.equal(result.proposal.routeNo, '202'); // "가능" 중 가장 먼저 도착
  assert.equal(result.failure, 'AI 응답이 JSON 형식이 아닙니다');
  assert.equal(readLog(logFile).at(-1).byAi, false);

  const broken = await agent.run({ snapshot, planned }, { askAi: async () => { throw new Error('x'); }, logFile: tmpLog() });
  assert.equal(broken.proposal.byAi, false);
  assert.equal(broken.proposal.routeNo, '202');
});

test('AI가 "불가"인 버스나 없는 버스를 제안하면 받지 않는다', async () => {
  const late = await agent.run({ snapshot, planned }, { askAi: fakeAi([propose('101')]).askAi, logFile: tmpLog() });
  assert.equal(late.proposal.byAi, false);
  assert.equal(late.proposal.routeNo, '202');
  assert.match(late.failure, /"불가"인 101번/);

  const unknown = await agent.run({ snapshot, planned }, { askAi: fakeAi([propose('999')]).askAi, logFile: tmpLog() });
  assert.equal(unknown.proposal.byAi, false);
  assert.match(unknown.failure, /목록에 없는 버스/);
});

test('정해 둔 시간이 넘으면 기다리지 않고 코드가 고른 버스를 돌려준다', async () => {
  let timer;
  const never = () => new Promise((resolve) => { timer = setTimeout(resolve, 5000); });
  const result = await agent.run({ snapshot, planned }, { askAi: never, logFile: tmpLog(), timeoutMs: 50 });
  clearTimeout(timer);
  assert.equal(result.proposal.byAi, false);
  assert.equal(result.proposal.routeNo, '202');
  assert.match(result.failure, /안에 끝나지 않았습니다/);
});

test('바꿔 탈 버스가 없으면 AI를 부르지 않고 제안도 없다', async () => {
  const only101 = { ...snapshot, arrivals: snapshot.arrivals.filter((a) => a.routeNo === '101') };
  const { askAi, calls } = fakeAi([propose('101')]);
  const result = await agent.run({ snapshot: only101, planned }, { askAi, logFile: tmpLog() });
  assert.equal(result.proposal, null);
  assert.equal(calls.length, 0);
});

test('재생 자료의 정답(expected)은 AI에게 가지 않는다', async () => {
  const marked = { ...replay, expected: 'SECRET-EXPECTED' };
  const snap = agent.replaySnapshot(marked, 1);
  assert.ok(!JSON.stringify(snap).includes('SECRET-EXPECTED'));
  const { askAi, calls } = fakeAi([tool('도착 정보 조회'), tool('노선 확인'), tool('버스별 도착 계산'), propose('202')]);
  await agent.run({ snapshot: snap, planned }, { askAi, logFile: tmpLog() });
  for (const call of calls) {
    assert.ok(!call.prompt.includes('expected') && !call.prompt.includes('SECRET-EXPECTED'));
    assert.ok(!call.systemPrompt.includes('expected'));
  }
});
