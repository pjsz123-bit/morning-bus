'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const live = require('../lib/live');

// 모두 가상의 정류장과 버스다.
const stops = ['S1', 'S2', 'S3', 'S4', 'S5'].map((nodeId) => ({ nodeId, name: nodeId }));

test('타는 곳이 내리는 곳보다 앞에 있을 때만 후보가 된다', () => {
  assert.equal(live.rideAfter(stops, 'S2', new Set(['S4'])).stopCount, 2);
  assert.equal(live.rideAfter(stops, 'S4', new Set(['S2'])), null); // 반대 방향
  assert.equal(live.rideAfter(stops, 'S9', new Set(['S4'])), null); // 서지 않는 정류장
});

test('같은 버스가 두 도시 자료에 나오면 하나로 합친다', () => {
  const merged = live.mergeArrivals([
    { cityCode: 'A', routeNo: '101', seconds: 300, goesToAlight: false, stopCount: null },
    { cityCode: 'B', routeNo: '101', seconds: 340, goesToAlight: true, stopCount: 5 },
    { cityCode: 'B', routeNo: '101', seconds: 1500, goesToAlight: true, stopCount: 5 }, // 다음 차
    { cityCode: 'A', routeNo: '202', seconds: 320, goesToAlight: true, stopCount: 4 },
  ]);
  assert.deepStrictEqual(merged.map((a) => [a.routeNo, a.seconds]), [['101', 300], ['202', 320], ['101', 1500]]);
  assert.equal(merged[0].alsoIn, 'B');
  assert.equal(merged[0].goesToAlight, true);
  assert.equal(merged[0].stopCount, 5);
});

test('같은 도시의 같은 번호 두 대는 합치지 않는다', () => {
  const merged = live.mergeArrivals([
    { cityCode: 'A', routeNo: '101', seconds: 300, goesToAlight: true, stopCount: 5 },
    { cityCode: 'A', routeNo: '101', seconds: 330, goesToAlight: true, stopCount: 5 },
  ]);
  assert.equal(merged.length, 2);
});

test('검색할 이름을 띄어쓰기 없는 짧은 이름으로도 만든다', () => {
  assert.deepStrictEqual(live.searchTerms('가나시장 건너'), ['가나시장건너', '가나시장']);
  assert.deepStrictEqual(live.searchTerms('다라대학교'), ['다라대학교', '다라대']);
});
