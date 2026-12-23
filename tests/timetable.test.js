'use strict';
// 실제 시간표로 막차 확인하기, 기차도 비교하기 시험. 진짜 호출은 하지 않는다. 응답, 이름, 좌표, 번호는 모두 가짜다.
// 가짜 응답의 모양은 공식 안내와 진짜 응답에서 확인한 칸 이름을 따른다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const odsay = require('../lib/odsay');
const timetable = require('../lib/timetable');
const trip = require('../lib/trip');
const app = require('../server');

app.deps.searchRoutes = async () => { throw new Error('시험에서 진짜 길찾기를 부르면 안 됩니다'); };
app.deps.searchStations = async () => { throw new Error('시험에서 진짜 검색을 부르면 안 됩니다'); };
app.deps.searchTrainStations = async () => { throw new Error('시험에서 진짜 기차역 검색을 부르면 안 됩니다'); };

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
const at = (text) => Date.parse(`${text}+09:00`);
const min = (h, m) => h * 60 + m;

// 가짜 응답
const BUS = { busID: 701, busNo: '701', busFirstTime: '05:30', busLastTime: '23:10', busInterval: '15', station: [{ stationID: 9001, stationName: '가상기점', stationDistance: 0, x: 20, y: 10 }, { stationID: 9002, stationName: '가상정류장', stationDistance: 5000, x: 20.01, y: 10.01 }] };
const times = (...list) => list.map((departureTime, i) => ({ subwayClass: 0, departureTime, startStationName: '가상', endStationName: '가상종점', firstLastFlag: i === 0 ? 1 : 0 }));
const SUBWAY = { stationID: 501, stationName: '가상', weekdaySchedule: { up: times('05:32', '12:00', '23:14') }, saturdaySchedule: { up: times('05:40', '23:30', '00:10') }, holidaySchedule: { up: times('06:00', '22:40') } };
const fares = (won) => ({ weekday: String(won), weekend: String(won + 100), holiday: String(won + 200) });
const TRAIN = { count: 4, startStationID: 901, endStationID: 900, station: [
  { railName: '가상선', trainClass: '누리로', trainNo: 12, departureTime: '18:30', arrivalTime: '18:46', wasteTime: '00:16', runDay: '월화수목금', generalFare: fares(2600), specialFare: {} },
  { railName: '가상선', trainClass: '무궁화', trainNo: 11, departureTime: '18:05', arrivalTime: '18:22', wasteTime: '00:17', runDay: '매일', generalFare: fares(2600), specialFare: {} },
  { railName: '가상선', trainClass: 'ITX-가상', trainNo: 13, departureTime: '18:20', arrivalTime: '18:36', wasteTime: '00:16', runDay: '토일', generalFare: fares(4800), specialFare: {} },
  { railName: '가상선', trainClass: '무궁화', trainNo: 14, departureTime: '모름', arrivalTime: '', wasteTime: '00:17', runDay: '매일', generalFare: {} },
] };

// ── 시간표 읽기 ──

test('요일: 평일, 토요일, 일요일·공휴일을 구분하고, 새벽 4시 전은 전날 운행으로 본다', () => {
  const type = (text, opts) => timetable.dayInfo(at(text), opts);
  assert.deepStrictEqual([type('2026-12-23T22:00:00').type, type('2026-12-23T22:00:00').label, type('2026-12-23T22:00:00').char], ['weekday', '평일', '수']);
  assert.equal(type('2026-12-26T10:00:00').type, 'saturday');
  assert.deepStrictEqual([type('2026-12-27T10:00:00').type, type('2026-12-27T10:00:00').label], ['holiday', '일요일·공휴일']);
  assert.deepStrictEqual([type('2026-12-25T10:00:00').type, type('2026-12-25T10:00:00').fareKey], ['holiday', 'holiday']); // 금요일이지만 날짜가 정해진 공휴일
  assert.equal(type('2026-12-27T02:00:00').type, 'saturday'); // 일요일 새벽 2시는 토요일 막차 시간이다
  assert.equal(type('2026-12-27T02:00:00', { shift: false }).type, 'holiday'); // 기차는 달력 날짜로 본다
  assert.deepStrictEqual([type('2026-12-26T10:00:00').fareKey, type('2026-12-27T10:00:00').fareKey, type('2026-12-23T10:00:00').fareKey], ['weekend', 'weekend', 'weekday']);
});

test('버스 노선: 기점의 첫차·막차와 내 정류장까지의 거리를 읽는다. 읽을 수 없으면 null', () => {
  assert.deepStrictEqual(timetable.busTable(BUS, 9002), { kind: 'bus', first: min(5, 30), last: min(23, 10), km: 5 });
  assert.equal(timetable.busTable(BUS, 1).km, null); // 내 정류장이 목록에 없으면 거리를 모른다
  assert.equal(timetable.busTable({ ...BUS, busLastTime: '00:20' }, 9002).last, min(24, 20)); // 자정을 넘긴 막차
  assert.equal(timetable.busTable({ ...BUS, busLastTime: '' }, 9002), null);
  assert.equal(timetable.busTable({ ...BUS, busFirstTime: '5시' }, 9002), null);
  assert.equal(timetable.busTable(undefined, 9002), null);
});

test('역 시간표: 요일과 방향에 맞는 첫차·막차를 읽는다', () => {
  assert.deepStrictEqual(timetable.subwayTable(SUBWAY, 1, 'weekday'), { kind: 'subway', first: min(5, 32), last: min(23, 14) });
  assert.deepStrictEqual(timetable.subwayTable(SUBWAY, 1, 'saturday'), { kind: 'subway', first: min(5, 40), last: min(24, 10) }); // 0:10 은 그날의 막차
  assert.equal(timetable.subwayTable(SUBWAY, 1, 'holiday').last, min(22, 40));
  assert.equal(timetable.subwayTable(SUBWAY, 2, 'weekday'), null); // 받은 방향이 아니면 모르는 것
  assert.equal(timetable.subwayTable(undefined, 1, 'weekday'), null);
});

test('기차: 오늘 다니는 기차만 떠나는 순서로, 요일에 맞는 요금으로 읽는다', () => {
  const wed = timetable.trains(TRAIN, timetable.dayInfo(at('2026-12-23T18:00:00'), { shift: false }));
  assert.deepStrictEqual(wed, [
    { name: '무궁화', no: '11', dep: min(18, 5), rideMin: 17, fare: 2600 },
    { name: '누리로', no: '12', dep: min(18, 30), rideMin: 16, fare: 2600 },
  ]); // 토일만 다니는 기차와 시각을 읽을 수 없는 기차는 뺀다
  const sat = timetable.trains(TRAIN, timetable.dayInfo(at('2026-12-26T18:00:00'), { shift: false }));
  assert.deepStrictEqual(sat.map((t) => [t.name, t.fare]), [['무궁화', 2700], ['ITX-가상', 4900]]);
  assert.equal(timetable.trains(TRAIN, timetable.dayInfo(at('2026-12-25T18:00:00'), { shift: false }))[0].fare, 2800); // 공휴일 요금
  assert.deepStrictEqual(timetable.trains({}, { char: '수', fareKey: 'weekday' }), []);
});

// ── 막차 판단 (코드) ──

const subwayLeg = { type: 'subway', min: 20, line: '지하철 가상 1호선', lanes: ['가상 1호선'], ids: { stationID: 501, wayCode: 1 } };
const busLeg = (busIDs = [701]) => ({ type: 'bus', min: 30, line: '버스 701번', lanes: busIDs.map(String), ids: { busIDs, stopID: 9002 } });
const walk = (m) => ({ type: 'walk', min: m, distanceM: m * 60, lanes: [] });
const one = (leg, departMin, tables) => trip.markLastRides([{ label: 'x', totalMin: 5 + leg.min, legs: [walk(5), leg] }], departMin, undefined, tables)[0];
const tables = (kind, ids) => (kind === 'subway' ? (ids.stationID === 501 ? timetable.subwayTable(SUBWAY, ids.wayCode, 'weekday') : null) : ids.busID === 701 ? timetable.busTable(BUS, ids.stopID) : null);

test('지하철: 시간표가 있으면 "막차 23:14 지남"처럼 확실하게, 아직 다니면 밤늦어도 경고하지 않는다', () => {
  const late = one(subwayLeg, min(23, 12), tables); // 23:17 에 탄다
  assert.deepStrictEqual([late.ended, late.endedText, late.endedSure, late.legs[1].endedText], [true, '막차 23:14 지남', true, '막차 23:14 지남']);
  assert.equal(trip.lastRideWarning(late), '이 길은 지금 탈 수 없어요 (막차 23:14 지남).');
  assert.equal(trip.legCards(late)[1].flag, '막차 23:14 지남');
  const ok = one(subwayLeg, min(23, 9), tables); // 23:14 에 탄다: 막차를 탈 수 있다
  assert.deepStrictEqual([ok.ended, ok.endedText, trip.lastRideWarning(ok)], [false, undefined, '']);
  const early = one(subwayLeg, min(22, 40), tables);
  assert.equal(early.ended, false);
  const afterMidnight = one(subwayLeg, min(0, 30), tables);
  assert.deepStrictEqual([afterMidnight.ended, afterMidnight.endedText], [true, '막차 23:14 지남']);
  const dawn = one(subwayLeg, min(5, 0), tables); // 5:05 에 탄다
  assert.deepStrictEqual([dawn.ended, dawn.endedText, dawn.endedSure], [true, '첫차 5:32 전', true]);
});

test('시간표가 없으면 지금의 어림 경고 그대로다', () => {
  const noTable = one({ ...subwayLeg, ids: { stationID: 999, wayCode: 1 } }, min(23, 40), tables);
  assert.deepStrictEqual([noTable.ended, noTable.endedText, trip.lastRideWarning(noTable), trip.legCards(noTable)[1].flag], [true, undefined, trip.LAST_RIDE_WARNING, trip.LAST_RIDE_FLAG]);
  const noIds = one({ type: 'subway', min: 20, line: '지하철', lanes: ['가상'] }, min(23, 40), tables);
  assert.deepStrictEqual([noIds.ended, noIds.endedText], [true, undefined]);
  assert.equal(one(subwayLeg, min(23, 40)).endedText, undefined); // 시간표 찾는 함수를 주지 않으면 예전과 같다
  assert.equal(one(subwayLeg, min(22, 0)).ended, false);
});

test('버스: 기점 출발 시각만 알므로, 확실한 경우와 "지났을 수 있음"을 나눈다', () => {
  // 기점 막차 23:10, 내 정류장은 기점에서 5km → 넉넉히 20분 뒤(23:30)까지는 올 수 있다고 본다.
  const before = one(busLeg(), min(23, 0), tables); // 23:05 에 탄다: 막차가 아직 기점을 떠나지 않았다
  assert.deepStrictEqual([before.ended, before.endedText], [false, undefined]);
  const between = one(busLeg(), min(23, 15), tables); // 23:20: 막차가 기점을 떠났지만 아직 오는 중일 수 있다
  assert.deepStrictEqual([between.ended, between.endedText, between.endedSure], [true, '막차가 지났을 수 있음 · 기점 23:10 출발', false]);
  assert.equal(trip.lastRideWarning(between), '막차가 지났을 수 있음 · 기점 23:10 출발. 운행 시간을 확인하세요.');
  const after = one(busLeg(), min(23, 30), tables); // 23:35
  assert.deepStrictEqual([after.ended, after.endedText, after.endedSure], [true, '막차 지남 · 기점 23:10 출발', true]);
  const dawn = one(busLeg(), min(5, 0), tables);
  assert.deepStrictEqual([dawn.ended, dawn.endedText], [true, '첫차 전 · 기점 5:30 출발']);
  // 어림으로는 경고하지 않던 시각(밤 9시대)도 시간표가 있으면 확실하게 알린다.
  const earlyLast = (kind, ids) => timetable.busTable({ ...BUS, busLastTime: '21:10' }, ids.stopID);
  assert.deepStrictEqual([one(busLeg(), min(21, 40), earlyLast).endedText, one(busLeg(), min(21, 40)).ended], ['막차 지남 · 기점 21:10 출발', false]);
  // 내 정류장까지의 거리를 모르면 기점 막차 뒤는 모두 "지났을 수 있음"이다.
  const unknownKm = one({ ...busLeg(), ids: { busIDs: [701], stopID: 1 } }, min(23, 50), tables);
  assert.deepStrictEqual([unknownKm.ended, unknownKm.endedSure], [true, false]);
});

test('버스가 여러 대인 구간은 한 대라도 다니면 탈 수 있다. 시간표를 모르는 버스는 어림을 쓴다', () => {
  const both = (kind, ids) => timetable.busTable(ids.busID === 702 ? { ...BUS, busLastTime: '23:50' } : BUS, ids.stopID);
  assert.equal(one(busLeg([701, 702]), min(23, 35), both).ended, false); // 702번은 아직 다닌다
  const mixed = one(busLeg([701, 703]), min(23, 35), tables); // 703번은 시간표가 없고 어림으로는 끊겼을 수 있는 시각
  assert.deepStrictEqual([mixed.ended, mixed.endedSure, mixed.endedText], [true, false, trip.LAST_RIDE_FLAG]);
  const mixedEarly = one(busLeg([701, 703]), min(23, 16), tables); // 703번은 어림으로 아직 다니는 시각(23:21)
  assert.equal(mixedEarly.ended, false);
  const night = one({ ...busLeg(), lanes: ['N701'] }, min(23, 35), tables); // 심야버스는 밤에 다니는 것으로 본다
  assert.equal(night.ended, false);
});

test('시간표를 받아 볼 구간: 밤 9시부터 새벽 5시 30분 사이에 타는 지하철·버스만, 앞의 길 4개, 버스는 2대까지, 같은 것은 한 번', () => {
  const r = (...legs) => ({ label: 'x', legs });
  const routes = [r(walk(5), subwayLeg, walk(2), busLeg([701, 702, 703])), r(walk(5), busLeg([702])), r(walk(1), subwayLeg), r(walk(1), busLeg([704])), r(walk(1), busLeg([705]))];
  assert.deepStrictEqual(trip.lastRideLookups(routes, min(20, 40)), [{ kind: 'bus', ids: { busID: 701 } }, { kind: 'bus', ids: { busID: 702 } }]); // 20:45 지하철은 아직 이르다. 그 뒤의 버스 구간은 21:07 에 타므로 받아 본다(앞의 2대만)
  assert.deepStrictEqual(trip.lastRideLookups(routes, min(20, 30)), []); // 모두 밤 9시 전에 탄다
  assert.deepStrictEqual(trip.lastRideLookups(routes, min(22, 0)).map((x) => `${x.kind}:${x.ids.busID || x.ids.stationID}`), ['subway:501', 'bus:701', 'bus:702', 'bus:704']);
  assert.deepStrictEqual(trip.lastRideLookups(routes, min(14, 0)), []); // 낮에는 받지 않는다
  assert.deepStrictEqual(trip.lastRideLookups([r(walk(5), { type: 'bus', min: 10, lanes: ['1'] })], min(23, 0)), []); // 번호가 없는 구간(재생 자료)은 받지 않는다
  assert.deepStrictEqual([trip.LAST_RIDE.lookupFromMin, trip.LAST_RIDE.lookupRoutes, trip.LAST_RIDE.lookupLanes, trip.LAST_RIDE.busMinPerKm], [21 * 60, 4, 2, 4]);
});

// ── 시간표 호출 (가짜 응답) ──

function fakeOdsay() {
  const dir = tmpDir();
  const files = { cache: path.join(dir, 'cache.json'), usage: path.join(dir, 'usage.json'), sample: path.join(dir, 'sample.json'), search: path.join(dir, 'search.json'), timetable: path.join(dir, 'timetables.json') };
  const urls = [];
  let clock = at('2026-12-23T22:00:00');
  const answers = { busLaneDetail: { result: BUS }, searchSubwaySchedule: { result: SUBWAY }, trainServiceTime: { result: TRAIN } };
  const deps = { files, key: 'k+/=', now: () => clock, fetchJson: async (url) => { urls.push(url); return answers[url.match(/api\/(\w+)\?/)[1]]; } };
  return { dir, files, urls, deps, answers, tick: (ms) => { clock += ms; } };
}

test('시간표 호출: 종류마다 맞는 주소와 입력값으로 부르고, 받은 것은 7일 동안 다시 쓴다', async () => {
  const f = fakeOdsay();
  const bus = await odsay.fetchTimetable('bus', { busID: 701 }, f.deps);
  const subway = await odsay.fetchTimetable('subway', { stationID: 501, wayCode: 1 }, f.deps);
  const train = await odsay.fetchTimetable('train', { startID: 901, endID: 900 }, f.deps);
  assert.deepStrictEqual(f.urls.map((u) => u.replace(/&apiKey=.*/, '')), [
    'https://api.odsay.com/v1/api/busLaneDetail?busID=701',
    'https://api.odsay.com/v1/api/searchSubwaySchedule?stationID=501&wayCode=1',
    'https://api.odsay.com/v1/api/trainServiceTime?startStationID=901&endStationID=900',
  ]);
  assert.ok(f.urls.every((u) => u.endsWith('&apiKey=k%2B%2F%3D'))); // 키는 한 번만 인코딩해서 붙인다
  assert.deepStrictEqual([bus.source, subway.source, train.source, train.usage.count, train.usage.timetable, train.usage.timetableLimit], ['api', 'api', 'api', 3, 3, 8]);
  // 버스 노선은 쓸 것만 저장한다: 정류장 이름과 좌표는 저장하지 않는다.
  assert.deepStrictEqual(bus.data, { busID: 701, busFirstTime: '05:30', busLastTime: '23:10', busInterval: '15', station: [{ stationID: 9001, stationDistance: 0 }, { stationID: 9002, stationDistance: 5000 }] });
  const savedText = fs.readFileSync(f.files.timetable, 'utf8');
  assert.doesNotMatch(savedText, /k\+\/=|k%2B|가상기점|apiKey/);
  // 6일 뒤: 저장해 둔 것을 쓰고 호출하지 않는다.
  f.tick(6 * 24 * 3600 * 1000);
  const again = await odsay.fetchTimetable('bus', { busID: 701 }, f.deps);
  assert.deepStrictEqual([again.source, f.urls.length, again.usage.count], ['cache', 3, 0]); // 날짜가 바뀌어 오늘 쓴 횟수는 0이다
  assert.equal(odsay.savedTimetables(f.deps).size, 3);
  // 7일이 지나면 다시 받는다.
  f.tick(1 * 24 * 3600 * 1000 + 1000);
  assert.equal(odsay.savedTimetable('bus', { busID: 701 }, f.deps), null);
  assert.equal((await odsay.fetchTimetable('bus', { busID: 701 }, f.deps)).source, 'api');
  assert.equal(f.urls.length, 4);
});

test('시간표 호출은 하루 8번까지, 길찾기와 합쳐 25번까지만 한다', async () => {
  const f = fakeOdsay();
  for (let i = 1; i <= 8; i++) await odsay.fetchTimetable('bus', { busID: i }, f.deps);
  await assert.rejects(() => odsay.fetchTimetable('bus', { busID: 9 }, f.deps), (err) => err.kind === 'limit' && /시간표를 8번/.test(err.message));
  assert.equal(f.urls.length, 8);
  assert.equal((await odsay.fetchTimetable('bus', { busID: 3 }, f.deps)).source, 'cache'); // 받아 둔 것은 한도와 상관없이 쓴다
  // 길찾기와 함께 센다: 길찾기를 22번 쓴 날에는 시간표를 3번만 더 받을 수 있다.
  const g = fakeOdsay();
  fs.writeFileSync(g.files.usage, JSON.stringify({ day: '2026-12-23', count: 22, lastAt: 0 }));
  for (let i = 1; i <= 3; i++) await odsay.fetchTimetable('bus', { busID: i }, g.deps);
  await assert.rejects(() => odsay.fetchTimetable('bus', { busID: 4 }, g.deps), (err) => err.kind === 'limit' && /25번/.test(err.message));
  assert.deepStrictEqual([odsay.usage({ usageFile: g.files.usage, now: g.deps.now }).count, odsay.usage({ usageFile: g.files.usage, now: g.deps.now }).timetable], [25, 3]);
  // 길찾기를 한 번 하면 시간표 횟수는 그대로이고 합친 횟수만 는다.
  const h = fakeOdsay();
  await odsay.fetchTimetable('bus', { busID: 1 }, h.deps);
  const found = await odsay.searchRoutes({ from: { lat: 10, lng: 20 }, to: { lat: 10.1, lng: 20.1 } }, { ...h.deps, fetchJson: async () => ({ result: { path: [{ info: { totalTime: 10, payment: 1500, totalWalk: 0 }, subPath: [{ trafficType: 2, sectionTime: 10, lane: [{ busNo: '1', busID: 1 }], startID: 1 }] }] } }) });
  assert.equal(found.usage.timetable, 1);
  const used = odsay.usage({ usageFile: h.files.usage, now: h.deps.now });
  assert.deepStrictEqual([used.count, used.timetable], [2, 1]);
});

test('시간표 호출이 오류면 저장하지 않고, 오류 문구에 키가 남지 않는다 (실패해도 한 번으로 센다)', async () => {
  const f = fakeOdsay();
  f.answers.busLaneDetail = { error: [{ code: '500', message: 'ApiKeyAuthFailed k+/= k%2B%2F%3D' }] };
  await assert.rejects(() => odsay.fetchTimetable('bus', { busID: 701 }, f.deps), (err) => err.kind === 'auth' && !/k\+\/=|k%2B/.test(err.message));
  assert.equal(fs.existsSync(f.files.timetable), false);
  assert.equal(odsay.usage({ usageFile: f.files.usage, now: f.deps.now }).timetable, 1);
  await assert.rejects(() => odsay.fetchTimetable('plane', {}, f.deps), (err) => err.kind === 'format');
});

test('길찾기 응답에서 시간표를 찾을 번호(노선, 타는 정류장, 역과 방향)를 구간에 남긴다', () => {
  const data = { result: { path: [{ info: { totalTime: 30, payment: 1500, totalWalk: 100, busTransitCount: 1, subwayTransitCount: 1 }, subPath: [
    { trafficType: 3, sectionTime: 2, distance: 100 },
    { trafficType: 2, sectionTime: 10, lane: [{ busNo: '701', busID: 701 }, { busNo: '702', busID: 702 }], startID: 9002, startName: '가상정류장', endName: '가상역' },
    { trafficType: 1, sectionTime: 18, lane: [{ name: '가상 1호선', subwayCode: 41 }], startID: 501, wayCode: 1, startName: '가상', endName: '새벽' },
  ] }] } };
  const legs = odsay.parseRoutes(data)[0].legs;
  assert.deepStrictEqual([legs[0].ids, legs[1].ids, legs[2].ids], [undefined, { busIDs: [701, 702], stopID: 9002 }, { stationID: 501, wayCode: 1 }]);
  // 화면, 기록, AI에게 가는 글에는 번호가 없다.
  const route = odsay.parseRoutes(data)[0];
  assert.doesNotMatch(JSON.stringify([trip.summary(route), trip.legCards(route)]), /9002|"ids"|busIDs/);
});

test('목적지가 기차역인지는 저장해 둔 기차역 검색 결과에서 찾는다 (호출하지 않는다)', () => {
  const f = fakeOdsay();
  const saved = { entries: [
    { key: '가상#train', data: { result: [{ stationID: 900, stationName: '가상', x: 20.05, y: 10.05, haveDestinationTerminals: true, arrivalTerminals: [{ stationID: 901, stationName: '새벽', x: 20, y: 10.01 }] }] } },
    { key: '가상', data: { result: { station: [{ stationID: 1, stationName: '가상', x: 20.05, y: 10.05 }] } } }, // 기차역 검색이 아닌 것은 보지 않는다
  ] };
  fs.writeFileSync(f.files.search, JSON.stringify(saved));
  assert.deepStrictEqual(odsay.savedTrainStation({ lat: 10.0501, lng: 20.0501 }, f.deps), { id: 900, name: '가상', lat: 10.05, lng: 20.05, arrivals: [{ id: 901, name: '새벽', lat: 10.01, lng: 20 }] });
  assert.equal(odsay.savedTrainStation({ lat: 10.06, lng: 20.05 }, f.deps), null); // 1km 떨어진 곳은 그 역이 아니다
  assert.equal(odsay.savedTrainStation({ lat: 10.05, lng: 20.05 }, { files: { search: path.join(f.dir, 'none.json') } }), null);
  assert.equal(f.urls.length, 0);
});

// ── 기차 길 만들기 (코드) ──

test('기차 길: 역에 닿은 뒤 다음 기차까지 기다리는 시간을 넣고, 요금은 역까지의 요금에 기차 요금을 더한다', () => {
  const head = { label: '버스 5번', totalMin: 10, transfers: 0, walkM: 200, fare: 1500, signature: 'sig:5', legs: [walk(2), { type: 'bus', min: 8, line: '버스 5번', lanes: ['5'] }] };
  const list = timetable.trains(TRAIN, timetable.dayInfo(at('2026-12-23T18:00:00'), { shift: false }));
  const station = { from: '새벽역', to: '가상역', fromPoint: { lat: 10.01, lng: 20 }, toPoint: { lat: 10.05, lng: 20.05 } };
  const [made] = trip.trainRoutes([head], list, min(18, 0), station);
  // 18:10 에 역에 닿는다. 18:05 기차는 떠났고, 18:30 누리로를 탄다: 기다림 20분 + 기차 16분.
  assert.deepStrictEqual([made.label, made.totalMin, made.transfers, made.walkM, made.fare, made.viaTrain, made.intercity, made.ended], ['버스 5번 → 누리로', 46, 1, 200, 4100, true, false, false]);
  assert.equal(made.legs.reduce((sum, leg) => sum + leg.min, 0), made.totalMin);
  const card = trip.legCards(made)[2];
  assert.deepStrictEqual([card.title, card.detail, card.time, card.badge], ['누리로 18:30 출발', '새벽역 → 가상역 · 기다림 20분 포함', '36분', '기차']);
  assert.deepStrictEqual(trip.summary(made), { label: '버스 5번 → 누리로', minutes: 46, transfers: 1, walkM: 200, fare: 4100 }); // AI와 기록에는 역 이름과 좌표가 가지 않는다
  // 이미 역에 있으면 기차만 탄다. 타기까지 적어도 3분이 있어야 한다.
  const [atStation] = trip.trainRoutes([null], list, min(18, 3), station);
  assert.deepStrictEqual([atStation.label, atStation.totalMin, atStation.fare, atStation.transfers], ['누리로', 27 + 16, 2600, 0]); // 18:05 는 2분 뒤라 못 탄다
  assert.equal(trip.trainRoutes([null], list, min(18, 2), station)[0].label, '무궁화');
  // 오늘 남은 기차가 없으면 빈 목록.
  assert.deepStrictEqual(trip.trainRoutes([head], list, min(18, 30), station), []);
  // 역까지의 요금을 모르면 합계도 모르는 것으로 둔다.
  assert.equal(trip.trainRoutes([{ ...head, fare: null }], list, min(18, 0), station)[0].fare, null);
});

// ── 서버 ──

test('서버: 막차 시간표와 기차 비교', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const base = `http://${app.HOST}:${app.server.address().port}`;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const post = async (url, body = {}) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  let clock = 0;
  let calls = [];
  const reset = (when, { answers = {}, station = null } = {}) => {
    const dir = tmpDir();
    app.resetTrip('replay');
    app.resetTrip('live');
    Object.assign(app.deps, { outputDir: dir, placesFile: path.join(dir, 'places.json'), rulesFile: path.join(dir, 'my-rules.json'), homeFile: path.join(dir, 'home.json'), agentTimeoutMs: 2000 });
    clock = at(when);
    app.deps.now = () => clock;
    app.deps.askAi = async () => ({ ok: false, reason: 'AI가 답하지 못했습니다' });
    calls = [];
    const saved = new Map();
    app.deps.savedTimetables = () => saved;
    app.deps.fetchTimetable = async (kind, ids) => {
      calls.push(odsay.timetableKey(kind, ids));
      const data = answers[odsay.timetableKey(kind, ids)];
      if (!data) throw new odsay.OdsayError('api', '시간표가 없습니다.');
      return { data, source: 'api', usage: { count: 10 + calls.length, limit: 25, timetable: calls.length, timetableLimit: 8 } };
    };
    app.deps.savedTrainStation = () => station;
  };
  t.after(() => Object.assign(app.deps, { fetchTimetable: null, savedTimetables: null, savedTrainStation: null }));
  const subwayRoute = { label: '지하철 가상 1호선', totalMin: 25, transfers: 0, walkM: 300, fare: 1500, signature: 'sig:subway', legs: [walk(5), subwayLeg] };
  const busRoute = { label: '버스 701번', totalMin: 34, transfers: 0, walkM: 240, fare: 1500, signature: 'sig:bus', legs: [walk(4), busLeg()] };

  await t.test('서버를 시험에서 불러오면 시간표 기능은 꺼져 있다 (진짜 호출과 내 파일 읽기를 막는다)', () => {
    const fresh = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(fresh, /fetchTimetable: require\.main === module \? odsay\.fetchTimetable : null/);
    assert.match(fresh, /savedTimetables: require\.main === module \? odsay\.savedTimetables : null/);
    assert.match(fresh, /savedTrainStation: require\.main === module \? odsay\.savedTrainStation : null/);
  });

  await t.test('밤늦게 다시 찾으면 타는 구간의 시간표를 한 번만 받고, 지금 길의 막차가 지났으면 시각과 함께 확실하게 알린다', async () => {
    reset('2026-12-23T20:00:00', { answers: { 'subway:501:1': SUBWAY, 'bus:701': BUS } });
    app.deps.searchRoutes = async () => ({ routes: [subwayRoute, busRoute], source: 'api', usage: { count: 5, limit: 25 } });
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    const evening = (await post('/api/trip/position', { lat: 10, lng: 20 })).body;
    assert.deepStrictEqual([evening.card.headline, evening.card.warning, calls.length], ['집까지 25분', '', 0]); // 저녁 8시에는 시간표를 받지 않는다
    assert.ok(!evening.foot.some((text) => text.includes('시간표')));

    clock = at('2026-12-23T23:12:00'); // 23:17 에 지하철을 탄다. 평일 막차는 23:14
    const late = (await post('/api/trip/position', { lat: 10.002, lng: 20 })).body;
    assert.deepStrictEqual(calls, ['subway:501:1', 'bus:701']);
    assert.deepStrictEqual([late.card.warning, late.card.arrive, late.card.legs[1].flag], ['이 길은 지금 탈 수 없어요 (막차 23:14 지남).', '', '막차 23:14 지남']);
    assert.ok(late.foot.includes('막차는 받아 둔 시간표로 확인 (평일)'));
    assert.ok(late.foot.includes('오늘 남은 검색 13번')); // 시간표 호출도 함께 센다 (25 - 12)
    assert.ok(late.notices.some((n) => n.kind === 'lastride'));

    clock = at('2026-12-23T23:13:00');
    await post('/api/trip/position', { lat: 10.004, lng: 20 });
    assert.equal(calls.length, 2); // 받아 둔 시간표를 다시 쓴다
  });

  await t.test('막차가 아직 남았으면 밤 11시 40분에도 경고하지 않는다. 시간표를 못 받으면 어림 경고로 돌아간다', async () => {
    const lateSubway = { ...SUBWAY, weekdaySchedule: { up: times('05:32', '23:55') } };
    reset('2026-12-23T23:40:00', { answers: { 'subway:501:1': lateSubway } });
    app.deps.searchRoutes = async () => ({ routes: [subwayRoute], source: 'api', usage: { count: 5, limit: 25 } });
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    const ok = (await post('/api/trip/position', { lat: 10, lng: 20 })).body;
    assert.deepStrictEqual([ok.card.warning, ok.card.arrive], ['', '0:05 도착 예상']);

    reset('2026-12-23T23:40:00'); // 시간표 호출이 실패하는 날
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    const guess = (await post('/api/trip/position', { lat: 10, lng: 20 })).body;
    assert.deepStrictEqual([guess.card.warning, guess.card.legs[1].flag, calls], [trip.LAST_RIDE_WARNING, trip.LAST_RIDE_FLAG, ['subway:501:1']]);
    assert.ok(!guess.foot.some((text) => text.includes('시간표')));
  });

  await t.test('재생에서는 시간표를 받지 않는다', async () => {
    reset('2026-12-23T23:40:00', { answers: { 'subway:501:1': SUBWAY } });
    await post('/api/trip/shortcut', { mode: 'trip-replay', which: 'home' });
    for (let i = 0; i < 4; i++) await post('/api/trip/replay/next', {});
    assert.equal(calls.length, 0);
  });

  await t.test('목적지가 기차역이면 [기차도 비교하기 · 검색 2번 사용]을 보여 주고, 누르면 기다리는 시간을 넣은 기차 길을 함께 견준다', async () => {
    const station = { id: 900, name: '가상', lat: 10.05, lng: 20.05, arrivals: [{ id: 902, name: '먼', lat: 11, lng: 21 }, { id: 901, name: '새벽', lat: 10.01, lng: 20 }] };
    reset('2026-12-23T18:00:00', { answers: { 'train:901>900': TRAIN }, station });
    const searches = [];
    const busOnly = { label: '버스 1번', totalMin: 60, transfers: 0, walkM: 300, fare: 1500, signature: 'sig:1', legs: [walk(5), { type: 'bus', min: 55, line: '버스 1번', lanes: ['1'], from: '', to: '', stops: 20 }] };
    const head = { label: '버스 5번', totalMin: 10, transfers: 0, walkM: 120, fare: 1500, signature: 'sig:5', legs: [walk(2), { type: 'bus', min: 8, line: '버스 5번', lanes: ['5'], from: '', to: '', stops: 3 }] };
    app.deps.searchRoutes = async (query, opts = {}) => {
      searches.push({ to: query.to, gap: opts.gap });
      return { routes: query.to.lat === 10.01 ? [head] : [busOnly], source: 'api', usage: { count: 5 + searches.length, limit: 25 } }; // 타는 역까지의 길을 물으면 버스 5번
    };
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    const before = (await post('/api/trip/position', { lat: 10, lng: 20 })).body;
    assert.deepStrictEqual([before.train, before.options.cards[0].scope, calls.length], [{ button: '기차도 비교하기 · 검색 2번 사용' }, '버스·지하철·전철 기준', 0]);

    const after = (await post('/api/trip/train', { mode: 'trip' })).body;
    // 호출: 기차 시각표 1번(가장 가까운 역 901 → 목적지 역 900), 그 역까지의 길 1번.
    assert.deepStrictEqual(calls, ['train:901>900']);
    assert.deepStrictEqual(searches[1], { to: { lat: 10.01, lng: 20 }, gap: false });
    const top = after.options.cards[0];
    assert.deepStrictEqual([top.title, top.time, top.scope, top.fastest, top.current, top.arrive], ['버스 5번 → 누리로', '46분', '기차 포함', true, false, '18:46 도착 예상']);
    assert.ok(top.facts.includes('요금 4,100원부터'));
    assert.deepStrictEqual([top.legs[2].title, top.legs[2].detail], ['누리로 18:30 출발', '새벽역 → 집 · 기다림 20분 포함']);
    assert.equal(after.train.text, '기차 포함 · 새벽역에서 타는 다음 기차를 넣어 견줬습니다');
    assert.equal(after.train.button, undefined);
    // 계획은 그대로다. 기차 길로 바꾸려면 사람이 고르거나 Agent의 제안을 승인해야 한다.
    assert.equal(after.card.headline, '집까지 1시간');
    assert.equal((await post('/api/trip/train', { mode: 'trip' })).status, 409); // 두 번 부르지 않는다
    assert.equal(searches.length, 2);
    assert.equal(searches.filter((s) => s.to.lat === 10.01).length, 1);

    // 5분 뒤에 다시 찾으면 기차 길의 남은 시간도 5분 줄어든다 (기차 도착 시각은 그대로).
    clock = at('2026-12-23T18:05:00');
    const moved = (await post('/api/trip/position', { lat: 10.002, lng: 20 })).body;
    const trainCard = moved.options.cards.find((c) => c.title === '버스 5번 → 누리로');
    assert.deepStrictEqual([trainCard.time, trainCard.arrive, trainCard.scope], ['41분', '18:46 도착 예상', '기차 포함']);
    assert.equal(calls.length, 1);

    // 사람이 기차 길을 고르면 계획이 바뀌고, 큰 카드에 "기차 기다리는 시간 포함"이 적힌다.
    const picked = (await post('/api/trip/pick', { mode: 'trip', kind: 'fast' })).body;
    assert.deepStrictEqual([picked.card.headline, picked.card.caveat], ['집까지 41분', '예상 · 기차 기다리는 시간 포함']);
  });

  await t.test('목적지가 기차역이 아니면 버튼이 없다. 오늘 탈 기차가 없거나 호출이 실패하면 그 사실을 알리고 길은 그대로 둔다', async () => {
    reset('2026-12-23T18:00:00');
    const busOnly = { label: '버스 1번', totalMin: 60, transfers: 0, walkM: 300, fare: 1500, signature: 'sig:1', legs: [walk(5), { type: 'bus', min: 55, line: '버스 1번', lanes: ['1'], from: '', to: '', stops: 20 }] };
    app.deps.searchRoutes = async () => ({ routes: [busOnly], source: 'api', usage: { count: 5, limit: 25 } });
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    const plain = (await post('/api/trip/position', { lat: 10, lng: 20 })).body;
    assert.equal(plain.train, undefined);
    assert.equal((await post('/api/trip/train', { mode: 'trip' })).status, 409);

    const station = { id: 900, name: '가상', lat: 10.05, lng: 20.05, arrivals: [{ id: 901, name: '새벽', lat: 10.0001, lng: 20 }] }; // 타는 역이 바로 옆(700m 안)
    reset('2026-12-23T19:00:00', { answers: { 'train:901>900': TRAIN }, station });
    let n = 0;
    app.deps.searchRoutes = async () => { n += 1; return { routes: [busOnly], source: 'api', usage: { count: 5, limit: 25 } }; };
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    await post('/api/trip/position', { lat: 10, lng: 20 });
    const none = (await post('/api/trip/train', { mode: 'trip' })).body; // 19시에는 남은 기차가 없다
    assert.deepStrictEqual([none.train, none.options.cards[0].scope, none.card.headline, n], [{ text: '지금 떠나서 탈 수 있는 기차가 오늘은 없습니다' }, '버스·지하철·전철 기준', '집까지 1시간', 1]); // 역이 바로 옆이라 역까지의 길은 부르지 않는다

    reset('2026-12-23T18:00:00', { station }); // 시각표 호출이 실패
    await post('/api/trip/home', { lat: 10.05, lng: 20.05 });
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' });
    await post('/api/trip/position', { lat: 10, lng: 20 });
    const failed = (await post('/api/trip/train', { mode: 'trip' })).body;
    assert.deepStrictEqual([failed.train, failed.card.headline], [{ button: '기차도 비교하기 · 검색 2번 사용', text: '시간표가 없습니다.', error: true }, '집까지 1시간']);
  });

  await t.test('화면: 버튼과 안내는 서버가 준 글을 textContent 로 넣고, 누르면 한 번만 보낸다', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(html, /<button type="button" id="btn-train" class="btn ghost wide" hidden><\/button>/);
    assert.match(js, /\$\('btn-train'\)\.textContent = train && train\.button \? train\.button : ''/);
    assert.match(js, /\$\('btn-train'\)\.disabled = true;[^\n]*\n[^\n]*\n\s*tripPost\('\/api\/trip\/train', \{\}\)/);
    assert.doesNotMatch(js, /innerHTML/);
  });
});
