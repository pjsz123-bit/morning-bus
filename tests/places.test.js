'use strict';
// 저장된 목적지(집, 최근 고른 곳) 시험. 임시 폴더만 쓴다. 좌표와 이름은 모두 가짜다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const places = require('../lib/places');

const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-test-'));
  return { file: path.join(dir, 'places.json'), legacyHomeFile: path.join(dir, 'home.json') };
};
const place = (name, lat = 10) => ({ name, kind: 'bus', area: '가상시', lat, lng: 20 });

test('아무것도 없으면 집도 최근 고른 곳도 없다', () => {
  assert.deepStrictEqual(places.load(tmp()), { home: null, recent: [] });
});

test('예전 집 위치 파일이 있으면 "집"으로 쓴다. 새로 저장하면 새 파일을 쓴다', () => {
  const opts = tmp();
  fs.writeFileSync(opts.legacyHomeFile, JSON.stringify({ lat: 10.05, lng: 20.05 }));
  assert.deepStrictEqual(places.load(opts).home, { name: '집', lat: 10.05, lng: 20.05 });
  places.setHome({ lat: 11, lng: 21 }, opts);
  assert.deepStrictEqual(places.load(opts).home, { name: '집', lat: 11, lng: 21 });
  assert.throws(() => places.setHome({ lat: 999, lng: 0 }, opts));
});

test('최근 고른 곳은 3개까지, 방금 고른 곳이 맨 앞이고, 같은 곳은 하나만 남는다', () => {
  const opts = tmp();
  for (const name of ['가', '나', '다', '라', '나']) places.addRecent(place(`${name}역`), opts);
  assert.deepStrictEqual(places.load(opts).recent.map((r) => r.name), ['나역', '라역', '다역']);
  places.setHome({ lat: 11, lng: 21 }, opts); // 집을 저장해도 최근 고른 곳은 그대로다
  assert.equal(places.load(opts).recent.length, 3);
  places.addRecent({ name: '좌표 없는 곳' }, opts); // 좌표가 이상하면 넣지 않는다
  assert.equal(places.load(opts).recent[0].name, '나역');
});
