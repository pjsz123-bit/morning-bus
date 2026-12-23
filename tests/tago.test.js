'use strict';
// 등교 모드의 버스 API 시험. 진짜 TAGO는 부르지 않는다. 키, 정류장, 응답은 모두 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');

const FAKE_KEY = 'fake+key/for=test';
process.env.TAGO_KEY = FAKE_KEY; // .env를 읽지 않게 가짜 키를 먼저 넣는다.

const tago = require('../lib/tago');
const live = require('../lib/live');

// 진짜 인터넷 대신 정해 둔 답을 돌려준다. 부른 주소는 calls에 남는다.
const calls = [];
function fakeFetch(answer, status = 200) {
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    return { status, text: async () => text };
  };
}
const ok = (items) => ({ response: { header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' }, body: { items, totalCount: 1 } } });
const bus = (routeid, routeno, arrtime) => ({ routeid, routeno, arrtime, arrprevstationcnt: 3 });

test('자료 없음: 오는 버스가 없으면 오류가 아니라 빈 목록이다', async () => {
  fakeFetch(ok('')); // 없으면 items가 빈 문자열로 온다
  assert.deepStrictEqual(await tago.arrivals('1', 'EMPTY1'), []);
  fakeFetch({ response: { header: { resultCode: '03', resultMsg: 'NODATA_ERROR' } } });
  assert.deepStrictEqual(await tago.arrivals('1', 'EMPTY2'), []);
});

test('정상: 버스가 한 대면 객체로 와도 목록으로 바꾼다', async () => {
  fakeFetch(ok({ item: bus('R1', 101, 300) }));
  assert.deepStrictEqual(await tago.arrivals('1', 'ONE'), [{ routeId: 'R1', routeNo: '101', stopsLeft: 3, seconds: 300 }]);
});

test('API 오류: HTTP 200이어도 resultCode가 오류면 오류로 알린다', async () => {
  fakeFetch({ response: { header: { resultCode: '99', resultMsg: 'UNKNOWN_ERROR' } } });
  await assert.rejects(tago.arrivals('1', 'ERR1'), (err) => {
    assert.ok(err instanceof tago.TagoError);
    assert.equal(err.kind, 'api');
    return true;
  });
});

test('API 오류: 인증 오류는 XML로 와도 알아채고, 오류 문구에 키를 남기지 않는다', async () => {
  fakeFetch(`<OpenAPI_ServiceResponse><cmmMsgHeader><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR ${FAKE_KEY}</returnAuthMsg></cmmMsgHeader></OpenAPI_ServiceResponse>`);
  await assert.rejects(tago.arrivals('1', 'ERR2'), (err) => {
    assert.equal(err.kind, 'auth');
    assert.ok(!err.message.includes(FAKE_KEY) && !err.message.includes(encodeURIComponent(FAKE_KEY)));
    assert.ok(!err.message.includes('http'));
    return true;
  });
});

test('같은 정류장은 30초 안에 다시 부르지 않는다', async () => {
  fakeFetch(ok({ item: [bus('R1', 101, 300), bus('R2', 202, 120)] }));
  const before = calls.length;
  const first = await tago.arrivals('1', 'TWICE');
  await tago.arrivals('1', 'TWICE');
  assert.equal(calls.length, before + 1);
  assert.deepStrictEqual(first.map((a) => a.routeNo), ['202', '101']); // 빨리 오는 순서
});

test('오류와 "오는 버스 없음"을 구별한다: 조회가 모두 실패하면 errors가 차고, 버스가 없을 뿐이면 errors가 비어 있다', async () => {
  const buses = [{ boardNodeId: 'A', routeId: 'R1', stopCount: 4 }];

  fakeFetch({ response: { header: { resultCode: '99', resultMsg: 'UNKNOWN_ERROR' } } });
  const failed = await live.fetchArrivals([{ cityCode: '1', nodeId: 'A' }, { cityCode: '2', nodeId: 'B' }], buses);
  assert.equal(failed.asked, 2);
  assert.equal(failed.errors.length, 2); // 화면은 이때 "버스 정보를 가져오지 못했습니다"를 보여 준다
  assert.deepStrictEqual(failed.arrivals, []);
  assert.equal(failed.errors[0].kind, 'api');

  fakeFetch(ok(''));
  const empty = await live.fetchArrivals([{ cityCode: '1', nodeId: 'C' }], buses);
  assert.deepStrictEqual(empty.errors, []); // 화면은 이때 "지금 오고 있는 버스가 없습니다"를 보여 준다
  assert.deepStrictEqual(empty.arrivals, []);
});
