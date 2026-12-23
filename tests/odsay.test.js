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
