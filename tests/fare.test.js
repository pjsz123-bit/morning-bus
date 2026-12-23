'use strict';
// 대경선 요금 계산(lib/fare.js) 시험. 진짜 길찾기와 진짜 AI는 부르지 않는다.
// 대경선의 역 이름과 영업거리는 공개된 요금표의 값이다. 버스 정류장과 그 밖의 이름은 가상이다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fare = require('../lib/fare');
const odsay = require('../lib/odsay');
const trip = require('../lib/trip');
const tripAgent = require('../lib/trip-agent');

const parse = (...paths) => odsay.parseRoutes({ result: { path: paths } });
// 길찾기 응답 모양의 가짜 구간
const walk = { trafficType: 3, sectionTime: 3, distance: 200 };
const bus = { trafficType: 2, sectionTime: 14, distance: 2700, lane: [{ busNo: '7' }], startName: '가상정류장', endName: '가상역앞' };
const city = { trafficType: 1, sectionTime: 34, distance: 21400, lane: [{ name: '대구 1호선' }], startName: '가상', endName: '대구역' };
const dg = (from, to, distance = 0) => ({ trafficType: 1, sectionTime: 44, distance, lane: [{ name: '대경선' }], startName: from, endName: to });
const pathOf = (payment, ...subPath) => ({ pathType: 3, info: { totalTime: subPath.reduce((s, l) => s + l.sectionTime, 0), totalWalk: 200, ...(payment ? { payment } : {}) }, subPath });

test('대경선 요금표: 구미 기준', () => {
  const table = { 사곡: 1500, 왜관: 1700, 서대구: 2400, 대구: 2500, 동대구: 2500, 경산: 2800 };
  for (const [to, won] of Object.entries(table)) {
    assert.equal(fare.daegyeongFare('구미', to), won, `구미~${to}`);
    assert.equal(fare.daegyeongFare(to, '구미'), won, `${to}~구미`); // 어느 방향이든 같다
  }
});

test('대경선 요금표: 다른 역 사이. 두 구간 이상을 지나도 200원은 한 번만 더한다', () => {
  assert.equal(fare.daegyeongFare('대구', '경산'), 1900);
  assert.equal(fare.daegyeongFare('동대구', '경산'), 1800);
  assert.equal(fare.daegyeongFare('왜관', '경산'), 2400); // 세 구간을 지난다
  assert.equal(fare.daegyeongFare('왜관', '대구'), 2100);
  assert.equal(fare.daegyeongFare('서대구', '동대구'), 1500); // 같은 구간, 10km 안
});

test('대경선: 역 이름 끝의 "역"은 떼고 견주고, 모르는 역이면 계산하지 않는다', () => {
  assert.equal(fare.daegyeongFare('대구역', '구미'), 2500); // 진짜 응답은 "대구역", "구미"처럼 섞여 온다
  assert.equal(fare.daegyeongFare(' 서대구역 ', '구미역'), 2400);
  assert.equal(fare.daegyeongFare('가상역', '구미'), null);
  assert.equal(fare.daegyeongFare('', '구미'), null);
});

test('대경선: 북삼은 영업거리 표에 없어서 길찾기가 준 구간 거리로 어림한다', () => {
  assert.equal(Object.hasOwn(fare.DAEGYEONG.km, '북삼'), false);
  assert.equal(fare.daegyeongFare('북삼', '구미', 9000), 1500); // 10km 안
  assert.equal(fare.daegyeongFare('북삼', '대구', 35000), 2200); // 25km 넘음 → 500원, 구간을 넘어 200원
  assert.equal(fare.daegyeongFare('북삼', '대구'), null); // 거리를 모르면 계산하지 않는다
  assert.equal(fare.daegyeongFare('북삼', '대구', 0), null);
});

test('대경선 숫자는 한 곳(DAEGYEONG)에 있고, 5km 단위 올림의 경계가 맞다', () => {
  const r = fare.DAEGYEONG;
  assert.deepStrictEqual([r.baseWon, r.baseKm, r.stepKm, r.stepWon, r.zoneWon, r.transferOffWon], [1500, 10, 5, 100, 200, 750]);
  const rule = { ...r, km: { 가: 0, 나: 10, 다: 10.01, 라: 15, 마: 15.01 }, zones: { 가: 'x', 나: 'x', 다: 'x', 라: 'x', 마: 'x' } };
  assert.deepStrictEqual(['나', '다', '라', '마'].map((to) => fare.daegyeongFare('가', to, 0, rule)), [1500, 1600, 1600, 1700]);
});

test('버스 → 대구 1호선 → 대경선 대구~구미 = 3,250원 (길찾기가 준 1,500원 + 대경선 2,500원 - 환승 750원)', () => {
  const [route] = parse(pathOf(1500, walk, bus, city, dg('대구역', '구미', 46400)));
  assert.deepStrictEqual([route.fare, route.fareCalc], [3250, true]);
  assert.equal(trip.fareText(route.fare, route.fareCalc), '요금 약 3,250원');
  assert.equal(trip.fareNote(route), '대경선 요금표 기준으로 계산 · 실제와 다를 수 있음');
  assert.deepStrictEqual(trip.summary(route), { label: '버스 7번 → 지하철 대구 1호선 → 지하철 대경선', minutes: 95, transfers: 2, walkM: 200, fare: 3250, fareCalc: true });
});

test('대경선만 타면 환승 할인이 없고, 버스·도시철도 몫은 길찾기가 준 값을 그대로 쓴다', () => {
  assert.equal(parse(pathOf(1500, walk, dg('대구역', '구미', 46400)))[0].fare, 2500); // 대경선만
  assert.equal(parse(pathOf(1950, walk, bus, dg('대구역', '구미', 46400)))[0].fare, 3700); // 길찾기가 1,950원을 준 길
  assert.equal(parse(pathOf(1500, walk, bus, dg('동대구', '경산', 12300)))[0].fare, 2550);
});

test('계산할 수 없으면 길찾기가 준 값을 "부터"로 둔다. 대경선이 없는 길도 그대로다', () => {
  const [unknown] = parse(pathOf(1500, walk, bus, dg('가상역', '구미', 46400))); // 모르는 역
  assert.deepStrictEqual([unknown.fare, unknown.fareCalc, trip.fareText(unknown.fare, unknown.fareCalc)], [1500, false, '요금 1,500원부터']);
  const [noGiven] = parse(pathOf(0, walk, bus, dg('대구역', '구미', 46400))); // 버스 몫을 모른다
  assert.deepStrictEqual([noGiven.fare, noGiven.fareCalc, trip.fareNote(noGiven)], [null, false, '']);
  const [plain] = parse(pathOf(1500, walk, bus, city));
  assert.deepStrictEqual([plain.fare, plain.fareCalc, trip.fareText(plain.fare, plain.fareCalc), trip.fareNote(plain)], [1500, false, '요금 1,500원부터', '길찾기 제공 값 · 거리 추가 요금이 빠질 수 있음']);
  assert.equal('fareCalc' in trip.summary(plain), false);
  // 이름이 비슷한 다른 노선은 대경선이 아니다.
  assert.equal(fare.isDaegyeong({ type: 'subway', lanes: ['대구 1호선'] }), false);
  assert.equal(fare.isDaegyeong({ type: 'bus', lanes: ['대경선'] }), false);
});

test('AI에게는 계산한 요금도 숫자만 넘기고, 계속 어림값이라고 알린다', () => {
  const [fast, slow] = parse(pathOf(1500, walk, bus, city, dg('대구역', '구미', 46400)), pathOf(1500, walk, { ...bus, sectionTime: 200, lane: [{ busNo: '8' }] }));
  const found = trip.candidates({ route: slow, setAtMin: 0 }, [fast, slow], 0);
  assert.equal(found.list[0].fareDiff, '약 1,750원 비쌈'); // 차이도 코드가 계산한다. 계산한 어림 요금이 끼면 "약"을 붙인다
  const sent = JSON.parse(tripAgent.buildPrompt(found.current, found.list));
  assert.equal(sent.후보[0].요금, '3,250원');
  assert.match(sent['요금 안내'], /어림값/);
});
