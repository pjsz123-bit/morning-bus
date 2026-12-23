'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const plan = require('../lib/plan');

// 가상 자료. expected는 여기 시험에서만 읽는다.
const replay = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'replay.json'), 'utf8'));
const rideMinOf = Object.fromEntries(replay.routes.map((r) => [r.routeNo, r.rideMin]));
const arrivalsOf = (frame) => frame.arrivals.map((a) => ({ routeNo: a.routeNo, seconds: a.arrtime, rideMin: rideMinOf[a.routeNo] }));

// 정답과 견줄 항목만 꺼낸다.
function answer(option) {
  const out = { routeNo: option.routeNo, busAt: option.busAt, leaveAt: option.leaveAt };
  if (option.latestLeaveAt !== undefined) out.latestLeaveAt = option.latestLeaveAt;
  out.classAt = option.classAt;
  out.status = option.status;
  return out;
}

replay.frames.forEach((frame, i) => {
  test(`재생 자료 ${i + 1}번째 상황 "${frame.title}"의 계산이 정답과 같다`, () => {
    const options = plan.evaluate(replay.settings, plan.toMin(frame.now), arrivalsOf(frame));
    assert.deepStrictEqual(options.map(answer), replay.expected[i]);
  });
});

test('처음 계획은 "가능" 중 강의실에 가장 먼저 도착하는 버스다', () => {
  const first = plan.buildView({ settings: replay.settings, nowMin: plan.toMin(replay.frames[0].now), arrivals: arrivalsOf(replay.frames[0]) });
  assert.deepStrictEqual(first.plan, { routeNo: '101', busAtMin: plan.toMin('08:20') });
  assert.equal(first.headline, '8:10에 나가세요 · 101번 · 강의실 8:40 도착 예상');
  assert.equal(first.warning, null);

  // 두 번째 상황을 처음 본다면: 303번이 더 일찍 도착하지만 "여유 부족"이라 "가능"인 202번을 고른다.
  const fresh = plan.buildView({ settings: replay.settings, nowMin: plan.toMin(replay.frames[1].now), arrivals: arrivalsOf(replay.frames[1]) });
  assert.equal(fresh.plan.routeNo, '202');
});

test('"가능"이 여럿이면 강의실 도착이 가장 이른 버스를 고른다', () => {
  const settings = { arriveBy: '09:00', walkToStopMin: 5, walkToClassMin: 8, marginMin: 5 };
  const arrivals = [
    { routeNo: 'A', seconds: 900, rideMin: 30 }, // 08:15 버스, 08:53 도착
    { routeNo: 'B', seconds: 1200, rideMin: 10 }, // 08:20 버스, 08:38 도착
  ];
  const view = plan.buildView({ settings, nowMin: plan.toMin('08:00'), arrivals });
  assert.equal(view.plan.routeNo, 'B');
});

test('이미 정한 버스가 "불가"가 되어도 계획은 그대로이고, 늦는다고 알린다', () => {
  const first = plan.buildView({ settings: replay.settings, nowMin: plan.toMin(replay.frames[0].now), arrivals: arrivalsOf(replay.frames[0]) });
  const second = plan.buildView({ settings: replay.settings, nowMin: plan.toMin(replay.frames[1].now), arrivals: arrivalsOf(replay.frames[1]), plan: first.plan });
  assert.equal(second.plan.routeNo, '101');
  assert.equal(second.current.status, '불가');
  assert.equal(second.headline, '101번이 늦어져요. 이대로면 9:05 도착');
  assert.deepStrictEqual(second.warning, { level: 'late', text: '5분 늦어요' });
});

test('오는 버스가 없으면 계획도 없다', () => {
  const view = plan.buildView({ settings: replay.settings, nowMin: plan.toMin('08:00'), arrivals: [] });
  assert.deepStrictEqual(view.options, []);
  assert.equal(view.plan, null);
  assert.equal(view.warning, null);
});

test('이상한 설정값은 계산하지 않고 이유를 알려 준다', () => {
  const now = plan.toMin('08:00');
  const bus = [{ routeNo: '101', seconds: 1200, rideMin: 12 }];
  assert.throws(() => plan.evaluate({ ...replay.settings, walkToStopMin: null }, now, bus), /집에서 정류장까지/);
  assert.throws(() => plan.evaluate({ ...replay.settings, walkToClassMin: -3 }, now, bus), /정류장에서 강의실까지/);
  assert.throws(() => plan.evaluate({ ...replay.settings, marginMin: '5' }, now, bus), /여유 시간/);
  assert.throws(() => plan.evaluate({ ...replay.settings, arriveBy: '25:00' }, now, bus), /도착해야 하는 시각/);
  assert.throws(() => plan.evaluate(replay.settings, NaN, bus), /지금 시각/);
});

test('남은 시간이나 타는 시간이 이상한 버스는 후보에서 뺀다', () => {
  const options = plan.evaluate(replay.settings, plan.toMin('08:00'), [
    { routeNo: '101', seconds: 1200, rideMin: 12 },
    { routeNo: '202', seconds: -5, rideMin: 15 },
    { routeNo: '303', seconds: 600, rideMin: null },
  ]);
  assert.deepStrictEqual(options.map((o) => o.routeNo), ['101']);
});

test('9시가 지난 뒤에는 지각 판단을 하지 않고 나갈 시각만 본다', () => {
  const settings = { arriveBy: '09:00', walkToStopMin: 5, walkToClassMin: 8, marginMin: 5 };
  const view = plan.buildView({ settings, nowMin: plan.toMin('17:00'), arrivals: [{ routeNo: '101', seconds: 1200, rideMin: 12 }], judgeLate: false });
  assert.equal(view.options[0].status, '가능');
  assert.equal(view.headline, '17:10에 나가세요 · 101번 · 강의실 17:40 도착 예상');
  assert.equal(view.warning, null);
});

test('실시간에서 정한 버스가 지나가 사라지면 계획을 새로 고른다', () => {
  const settings = { arriveBy: '09:00', walkToStopMin: 5, walkToClassMin: 8, marginMin: 5 };
  const old = { routeNo: '101', busAtMin: plan.toMin('07:40') };
  // 같은 101번이지만 30분 뒤 차는 다른 버스로 본다.
  const view = plan.buildView({ settings, nowMin: plan.toMin('07:42'), arrivals: [{ routeNo: '101', seconds: 1680, rideMin: 12 }], plan: old, maxShiftMin: 10 });
  assert.deepStrictEqual(view.plan, { routeNo: '101', busAtMin: plan.toMin('08:10') });
  assert.equal(view.warning, null);
});
