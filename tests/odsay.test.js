'use strict';
// ODsay 길찾기(lib/odsay.js) 시험. 진짜 ODsay는 부르지 않는다. 전부 가짜 응답이고 좌표와 키도 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const odsay = require('../lib/odsay');

const FAKE_KEY = 'ab/cd+ef=='; // 진짜 키처럼 / 와 + 가 들어 있는 가짜 키
const from = { lat: 10.0, lng: 20.0 };
const to = { lat: 10.05, lng: 20.05 };

function tmpFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
  return { cache: path.join(dir, 'cache.json'), usage: path.join(dir, 'usage.json'), sample: path.join(dir, 'sample.json') };
}

const walk = (min, m) => ({ trafficType: 3, sectionTime: min, distance: m });
const subway = (name, min) => ({ trafficType: 1, sectionTime: min, distance: 5000, stationCount: 4, lane: [{ name }], startName: '가상역', endName: '나라역' });
const bus = (no, min) => ({ trafficType: 2, sectionTime: min, distance: 3000, stationCount: 6, lane: { busNo: no }, startName: '가상정류장', endName: '나라정류장' });
const pathOf = (totalTime, subPath, totalWalk) => ({ info: { totalTime, totalWalk }, subPath });
// 일부러 시간순이 아니게 섞은 응답
const OK_BODY = { result: { searchType: 0, path: [
  pathOf(50, [walk(5, 300), bus('700', 41), walk(4, 250)], 550),
  pathOf(42, [walk(5, 300), subway('수도권 1호선', 20), walk(3, 200), bus('55', 10), walk(4, 250)], 750),
  pathOf(45, [walk(2, 100), subway('가상 2호선', 38), walk(3, 200)], 300), // 구간을 더하면 43분: 갈아타는 시간이 빠져 있다
] } };

// 가짜 응답을 돌려주고, 부른 주소를 모은다.
function fakeFetch(body) {
  const urls = [];
  const fetchJson = async (url) => {
    urls.push(url);
    if (body instanceof Error) throw body;
    return body;
  };
  return { fetchJson, urls };
}
// 호출 사이에 3분을 쉬는 규칙은 따로 시험하고, 나머지 시험에서는 꺼 둔다.
const OPTS = { key: FAKE_KEY, useSample: false, minGapMs: 0 };
const search = (fake, files, extra = {}) => odsay.searchRoutes({ from, to }, { fetchJson: fake.fetchJson, files, ...OPTS, ...extra });

test('결과를 총 소요 시간이 짧은 순서로 정렬하고, 큰 글씨에 쓸 내용을 만든다', async () => {
  const fake = fakeFetch(OK_BODY);
  const { routes, source } = await search(fake, tmpFiles());
  assert.equal(source, 'api');
  assert.deepStrictEqual(routes.map((r) => r.totalMin), [42, 45, 50]); // 구간의 합이 아니라 응답의 총 소요 시간을 쓴다
  assert.equal(routes[0].label, '지하철 1호선 → 버스 55번');
  assert.equal(routes[0].transfers, 1);
  assert.equal(routes[0].walkM, 750);
  assert.equal(routes[2].label, '버스 700번'); // lane 이 배열이 아니라 객체 하나로 와도 읽는다
  assert.equal(routes[2].transfers, 0);
});

test('주소: 경도는 SX/EX, 위도는 SY/EY 이고, 키는 encodeURIComponent 로 감싼다', async () => {
  const fake = fakeFetch(OK_BODY);
  await search(fake, tmpFiles());
  const url = fake.urls[0];
  assert.ok(url.startsWith('https://api.odsay.com/v1/api/searchPubTransPathT?'));
  assert.ok(url.includes('SX=20&SY=10&EX=20.05&EY=10.05'));
  assert.ok(url.endsWith('apiKey=ab%2Fcd%2Bef%3D%3D'));
  assert.ok(!url.includes(FAKE_KEY));
});

test('HTTP 200으로 온 오류를 본문에서 알아챈다 (오류 모양 두 가지)', async () => {
  const asObject = { error: { msg: '서버 내부 오류', code: '500' } };
  await assert.rejects(search(fakeFetch(asObject), tmpFiles()), (err) => err instanceof odsay.OdsayError && err.kind === 'api');
  const asArray = { error: [{ code: '500', message: `[ApiKeyAuthFailed] ApiKey authentication failed. ${FAKE_KEY}` }] };
  await assert.rejects(search(fakeFetch(asArray), tmpFiles()), (err) => {
    assert.equal(err.kind, 'auth');
    assert.ok(!err.message.includes(FAKE_KEY)); // 오류 문구에 키가 남지 않는다
    return true;
  });
  await assert.rejects(search(fakeFetch('엉뚱한 답'), tmpFiles()), { kind: 'format' });
  await assert.rejects(search(fakeFetch({ result: { path: [] } }), tmpFiles()), { kind: 'none' });
});

test('"집에서 700m 안"과 "길 없음"은 다른 오류와 구별한다', async () => {
  await assert.rejects(search(fakeFetch({ error: { msg: '출, 도착지가 700m이내입니다.', code: '-98' } }), tmpFiles()), { kind: 'near' });
  await assert.rejects(search(fakeFetch({ error: { msg: '검색결과가 없습니다.', code: '-99' } }), tmpFiles()), { kind: 'none' });
});

test('연결에 실패하면 주소나 키 없이 쉬운 말로 알린다', async () => {
  const boom = new Error(`connect failed https://api.odsay.com/?apiKey=${FAKE_KEY}`);
  await assert.rejects(search(fakeFetch(boom), tmpFiles()), (err) => {
    assert.equal(err.kind, 'network');
    assert.ok(!err.message.includes('apiKey') && !err.message.includes(FAKE_KEY));
    return true;
  });
});

test('같은 출발지와 도착지는 저장해 둔 것을 쓰고 다시 부르지 않는다', async () => {
  const files = tmpFiles();
  const fake = fakeFetch(OK_BODY);
  const first = await search(fake, files);
  const second = await search(fake, files);
  // 30m쯤 떨어진 곳도 같은 곳으로 본다.
  const near = await odsay.searchRoutes({ from: { lat: 10.0003, lng: 20.0 }, to }, { fetchJson: fake.fetchJson, files, ...OPTS });
  assert.equal(fake.urls.length, 1);
  assert.deepStrictEqual([first.source, second.source, near.source], ['api', 'cache', 'cache']);
  assert.deepStrictEqual(second.routes.map((r) => r.totalMin), [42, 45, 50]);
  assert.equal(second.usage.count, 1);
  // 멀리 떨어진 곳은 다시 부른다.
  await odsay.searchRoutes({ from: { lat: 10.01, lng: 20.0 }, to }, { fetchJson: fake.fetchJson, files, ...OPTS });
  assert.equal(fake.urls.length, 2);
});

test('진짜 호출 사이에 적어도 3분을 쉰다. 저장해 둔 곳은 쉬는 동안에도 볼 수 있다', async () => {
  const files = tmpFiles();
  const fake = fakeFetch(OK_BODY);
  let clock = Date.parse('2026-12-23T18:00:00+09:00');
  const opts = { fetchJson: fake.fetchJson, files, key: FAKE_KEY, useSample: false, now: () => clock }; // minGapMs 는 기본값(3분)
  const elsewhere = { from: { lat: 10.02, lng: 20.0 }, to };
  await odsay.searchRoutes({ from, to }, opts);

  clock += 2 * 60 * 1000 + 59 * 1000; // 2분 59초 뒤
  await assert.rejects(odsay.searchRoutes(elsewhere, opts), (err) => {
    assert.equal(err.kind, 'wait');
    assert.match(err.message, /1분쯤 뒤에 다시 찾습니다/);
    return true;
  });
  assert.equal(fake.urls.length, 1); // 부르지 않았고
  assert.equal(odsay.usage({ usageFile: files.usage, now: () => clock }).count, 1); // 횟수도 늘지 않았다
  assert.equal((await odsay.searchRoutes({ from, to }, opts)).source, 'cache');

  clock += 1000; // 3분 뒤
  assert.equal((await odsay.searchRoutes(elsewhere, opts)).source, 'api');
  assert.equal(fake.urls.length, 2);

  // 실패한 호출 뒤에도 3분을 쉰다.
  const failing = { ...opts, fetchJson: fakeFetch({ error: { msg: '서버 내부 오류', code: '500' } }).fetchJson };
  clock += 3 * 60 * 1000;
  await assert.rejects(odsay.searchRoutes({ from: { lat: 10.04, lng: 20.0 }, to }, failing), { kind: 'api' });
  await assert.rejects(odsay.searchRoutes({ from: { lat: 10.06, lng: 20.0 }, to }, opts), { kind: 'wait' });
});

test('하루 25번을 넘으면 부르지 않고 멈춘다. 날짜가 바뀌면 다시 센다', async () => {
  const files = tmpFiles();
  const day1 = Date.parse('2026-12-23T10:00:00+09:00');
  fs.writeFileSync(files.usage, JSON.stringify({ day: '2026-12-23', count: 24 }));
  const fake = fakeFetch(OK_BODY);

  const last = await search(fake, files, { now: () => day1 }); // 25번째
  assert.equal(last.usage.count, 25);
  const elsewhere = { from: { lat: 11, lng: 21 }, to };
  await assert.rejects(odsay.searchRoutes(elsewhere, { fetchJson: fake.fetchJson, files, ...OPTS, now: () => day1 }), (err) => {
    assert.equal(err.kind, 'limit');
    assert.match(err.message, /25번/);
    return true;
  });
  assert.equal(fake.urls.length, 1); // 26번째는 부르지 않았다
  // 한도를 넘어도 저장해 둔 곳은 계속 볼 수 있다.
  assert.equal((await search(fake, files, { now: () => day1 })).source, 'cache');

  const day2 = Date.parse('2026-12-24T08:00:00+09:00');
  const next = await odsay.searchRoutes(elsewhere, { fetchJson: fake.fetchJson, files, ...OPTS, now: () => day2 });
  assert.equal(next.usage.count, 1);
});

test('실패한 호출도 한 번으로 세고, 실패한 응답은 저장하지 않는다', async () => {
  const files = tmpFiles();
  await assert.rejects(search(fakeFetch({ error: { msg: '서버 내부 오류', code: '500' } }), files), { kind: 'api' });
  assert.equal(odsay.usage({ usageFile: files.usage }).count, 1);
  assert.ok(!fs.existsSync(files.cache));
  assert.ok(!fs.existsSync(files.sample));
});

test('처음 성공한 응답을 저장해 두고, 만드는 동안에는 그것을 다시 쓴다', async () => {
  const files = tmpFiles();
  const fake = fakeFetch(OK_BODY);
  await assert.rejects(search(fake, files, { useSample: true }), { kind: 'none' }); // 아직 저장된 것이 없다
  assert.equal(fake.urls.length, 0);
  await search(fake, files);
  assert.ok(fs.existsSync(files.sample));
  const again = await odsay.searchRoutes({ from: { lat: 12, lng: 22 }, to }, { fetchJson: fake.fetchJson, files, key: FAKE_KEY, useSample: true });
  assert.equal(again.source, 'sample');
  assert.equal(again.routes[0].totalMin, 42);
  assert.equal(fake.urls.length, 1); // 다시 부르지 않았다
});

// ── 역·정류장 이름 검색 ──

const station = (name, cls, x, y, extra = {}) => ({ stationClass: cls, stationName: name, stationID: 1, x, y, do: '가상도', gu: '가상시', dong: '가상동', ...extra });
const SEARCH_BODY = { result: { totalCount: 2, station: [station('가상역', 2, 20.05, 10.05, { laneName: '가상 1호선' }), station('가상역 앞', 1, 20.051, 10.051)] } };
const find = (name, fake, files, extra = {}) => odsay.searchStations(name, { fetchJson: fake.fetchJson, files: { ...files, search: path.join(path.dirname(files.cache), 'search.json') }, key: FAKE_KEY, ...extra });

test('검색: 결과를 이름, 종류, 좌표(x = 경도, y = 위도), 동네로 바꾼다. 하나만 오면 객체여도 목록으로 바꾼다', async () => {
  const fake = fakeFetch(SEARCH_BODY);
  const found = await find('가상역', fake, tmpFiles());
  assert.deepStrictEqual(found.stations[0], { name: '가상역', kind: 'subway', lat: 10.05, lng: 20.05, area: '가상도 가상시 가상동', line: '가상 1호선' });
  assert.equal(found.stations[1].kind, 'bus');
  assert.match(fake.urls[0], /searchStation\?stationName=%EA%B0%80%EC%83%81%EC%97%AD&/);
  assert.ok(fake.urls[0].endsWith('apiKey=ab%2Fcd%2Bef%3D%3D'));
  const one = await find('하나', fakeFetch({ result: { totalCount: 1, station: station('하나역', 3, 20, 10) } }), tmpFiles());
  assert.deepStrictEqual(one.stations.map((s) => [s.name, s.kind]), [['하나역', 'train']]);
});

test('검색: 같은 검색어는 저장해 둔 것을 쓰고 다시 부르지 않는다. 한도는 길찾기와 함께 센다', async () => {
  const files = tmpFiles();
  const fake = fakeFetch(SEARCH_BODY);
  assert.equal((await find('가상역', fake, files)).source, 'api');
  const again = await find('  가상역 ', fake, files);
  assert.equal(again.source, 'cache');
  assert.equal(fake.urls.length, 1);
  assert.equal(again.usage.count, 1);
  // 검색은 3분 쉬기에 넣지 않으므로, 검색한 바로 뒤에도 길찾기를 부를 수 있다.
  const routes = await odsay.searchRoutes({ from, to }, { fetchJson: fakeFetch(OK_BODY).fetchJson, files, key: FAKE_KEY, useSample: false });
  assert.equal(routes.usage.count, 2);
});

test('검색: 두 글자보다 짧으면 부르지 않는다. 결과가 없으면 빈 목록이고, 한도를 넘으면 멈춘다', async () => {
  const files = tmpFiles();
  const fake = fakeFetch({ result: { totalCount: 0 } });
  await assert.rejects(find('가', fake, files), { kind: 'short' });
  assert.equal(fake.urls.length, 0);
  assert.deepStrictEqual((await find('없는곳', fake, files)).stations, []);
  await assert.rejects(find('다른곳', fake, files, { limit: 1 }), { kind: 'limit' });
  assert.equal(fake.urls.length, 1);
});

test('검색: API 오류와 연결 실패를 쉬운 말로 알리고, 실패한 응답은 저장하지 않는다', async () => {
  const files = tmpFiles();
  await assert.rejects(find('가상역', fakeFetch({ error: [{ code: '-8', message: '필수 입력값 형식 및 범위 오류' }] }), files), { kind: 'api' });
  await assert.rejects(find('가상역', fakeFetch(new Error(`boom apiKey=${FAKE_KEY}`)), files), (err) => {
    assert.equal(err.kind, 'network');
    assert.ok(!err.message.includes(FAKE_KEY));
    return true;
  });
  assert.equal((await find('가상역', fakeFetch(SEARCH_BODY), files)).source, 'api'); // 실패한 것은 저장되지 않았다
});

// ── 다른 도시로 가는 길 (기차 4, 고속버스 5, 시외버스 6) ──

const far = (type, min, startName, endName, start, end, extra = {}) => ({ trafficType: type, sectionTime: min, distance: 200000, startName, endName, startX: start.lng, startY: start.lat, endX: end.lng, endY: end.lat, ...extra });
const A = { lat: 10.0, lng: 20.0 };
const B = { lat: 12.0, lng: 20.0 };
const INTERCITY_BODY = { result: { searchType: 1, trainCount: 2, busCount: 1, path: [
  { pathType: 12, info: { totalTime: 180 }, subPath: [far(5, 180, '가상터미널', '나라터미널', A, B)] },
  { pathType: 11, info: { totalTime: 80 }, subPath: [far(4, 80, '가상중앙', '나라중앙', A, B, { trainType: 1 })] },
  { pathType: 11, info: { totalTime: 170 }, subPath: [far(4, 170, '가상중앙', '나라중앙', A, B, { trainType: 3 })] },
  { pathType: 20, info: { totalTime: 140 }, subPath: [far(4, 95, '가상중앙', '옆도시', A, B, { trainType: 1 }), far(6, 45, '옆도시터미널', '나라터미널', A, B)] },
] } };

test('다른 도시: 기차, 고속버스, 시외버스 구간을 읽고 출발역과 도착역의 좌표를 꺼낸다', async () => {
  const { routes } = await search(fakeFetch(INTERCITY_BODY), tmpFiles());
  assert.deepStrictEqual(routes.map((r) => [r.label, r.totalMin, r.intercity, r.mixed]), [
    ['KTX·SRT', 80, true, false], ['KTX·SRT → 시외버스', 140, true, true], ['무궁화', 170, true, false], ['고속버스', 180, true, false],
  ]);
  assert.deepStrictEqual([routes[0].startName, routes[0].endName, routes[0].startPoint, routes[0].endPoint], ['가상중앙', '나라중앙', A, B]);
  assert.equal(routes[0].legs[0].type, 'train');
  assert.notEqual(routes[0].signature, routes[2].signature); // 열차 종류가 다르면 다른 길이다
  // 시내 길에는 이런 표시가 없다.
  const city = await search(fakeFetch(OK_BODY), tmpFiles());
  assert.ok(city.routes.every((r) => r.intercity === false && r.startPoint === null));
});

test('다른 도시: 이어서 부르는 두 번째 호출(gap: false)은 3분 쉬기를 따지지 않는다', async () => {
  const files = tmpFiles();
  const opts = { minGapMs: 3 * 60 * 1000 };
  await search(fakeFetch(INTERCITY_BODY), files, opts);
  const other = { from: { lat: 10.2, lng: 20.2 }, to: A };
  await assert.rejects(odsay.searchRoutes(other, { fetchJson: fakeFetch(OK_BODY).fetchJson, files, ...OPTS, ...opts }), { kind: 'wait' });
  const second = await odsay.searchRoutes(other, { fetchJson: fakeFetch(OK_BODY).fetchJson, files, ...OPTS, ...opts, gap: false });
  assert.equal(second.usage.count, 2);
});

// ── 기차역 이름 검색 (trainTerminals) ──

const TRAIN_BODY = { result: [
  { stationID: 1, stationName: '가상', x: 20.05, y: 10.05, haveDestinationTerminals: true, arrivalTerminals: [{ stationID: 2, stationName: '나라', x: 21, y: 11 }] },
  { stationID: 3, stationName: '옆(가상)', x: 20.2, y: 10.1, haveDestinationTerminals: false },
] };
const findTrain = (name, fake, files, extra = {}) => odsay.searchTrainStations(name, { fetchJson: fake.fetchJson, files: { ...files, search: path.join(path.dirname(files.cache), 'search.json') }, key: FAKE_KEY, ...extra });

test('기차역 검색: terminalName 으로 부르고, 이름에 "역"을 붙이고, 좌표는 x = 경도, y = 위도로 읽는다', async () => {
  const fake = fakeFetch(TRAIN_BODY);
  const found = await findTrain('가상', fake, tmpFiles());
  assert.deepStrictEqual(found.stations, [
    { name: '가상역', kind: 'train', lat: 10.05, lng: 20.05, area: '', line: '' },
    { name: '옆(가상)역', kind: 'train', lat: 10.1, lng: 20.2, area: '', line: '' },
  ]);
  assert.match(fake.urls[0], /trainTerminals\?terminalName=%EA%B0%80%EC%83%81&apiKey=ab%2Fcd%2Bef%3D%3D$/);
  assert.deepStrictEqual((await findTrain('없는곳', fakeFetch({ result: [] }), tmpFiles())).stations, []);
});

test('기차역 검색: 같은 이름은 저장해 둔 것을 쓰고, 이름 검색과 따로 저장하며, 한도는 함께 센다', async () => {
  const files = tmpFiles();
  const fake = fakeFetch(TRAIN_BODY);
  assert.equal((await find('가상', fakeFetch(SEARCH_BODY), files)).usage.count, 1); // 같은 낱말의 이름 검색
  assert.equal((await findTrain('가상', fake, files)).source, 'api'); // 이름 검색의 저장분을 잘못 쓰지 않는다
  const again = await findTrain('가상', fake, files);
  assert.deepStrictEqual([again.source, again.usage.count, fake.urls.length], ['cache', 2, 1]);
  await assert.rejects(findTrain('다른곳', fake, files, { limit: 2 }), { kind: 'limit' });
  await assert.rejects(findTrain('가', fake, files), { kind: 'short' });
  await assert.rejects(findTrain('오류', fakeFetch({ error: [{ code: '-8', message: '필수 입력값 형식 및 범위 오류' }] }), files), { kind: 'api' });
});

test('3분 쉬는 중이라고 알릴 때 남은 시간(초)을 함께 준다', async () => {
  const files = tmpFiles();
  let now = Date.parse('2026-12-23T09:00:00+09:00');
  const opts = { minGapMs: 3 * 60 * 1000, now: () => now };
  await search(fakeFetch(OK_BODY), files, opts);
  now += 50 * 1000;
  await assert.rejects(odsay.searchRoutes({ from: { lat: 10.3, lng: 20.3 }, to }, { fetchJson: fakeFetch(OK_BODY).fetchJson, files, ...OPTS, ...opts }), (err) => {
    assert.deepStrictEqual([err.kind, err.waitSec], ['wait', 130]);
    return true;
  });
});
