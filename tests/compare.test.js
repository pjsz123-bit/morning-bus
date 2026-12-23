'use strict';
// 비교 실험 시험. 가상 상황 12개와 코드만 쓴다. 진짜 길찾기와 진짜 AI는 부르지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const compare = require('../compare');

const data = JSON.parse(fs.readFileSync(compare.FILE, 'utf8'));
const rows = compare.runAll(data.scenarios);
const row = (id) => rows.find((r) => r.id === id);

test('비교 자료: 가상 상황 12개, 상황마다 지금 길과 다른 길 2~3개, 기준, 시각이 있고 좌표와 실제 이름은 없다', () => {
  assert.equal(data.scenarios.length, 12);
  assert.deepStrictEqual(data.scenarios.map((s) => s.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  for (const sc of data.scenarios) {
    assert.ok(sc.others.length >= 2 && sc.others.length <= 3, String(sc.id));
    assert.match(sc.clock, /^\d\d:\d\d$/);
    assert.ok(['fast', 'transfers', 'walk', 'fare'].includes(sc.criterion));
    for (const r of [sc.current, ...sc.others]) {
      assert.match(r.label, /^(급행버스|버스|지하철 가상) ?\d+(번|호선)( → (급행버스|버스|지하철 가상) ?\d+(번|호선))*$/, r.label); // 지어낸 이름만
      assert.ok(r.legs.length > 0 && r.legs.every((l) => ['walk', 'bus', 'subway'].includes(l[0]) && Number.isInteger(l[1])));
      assert.equal(r.walkM, r.legs.filter((l) => l[0] === 'walk').reduce((sum, l) => sum + l[2], 0), r.label); // 걷는 거리는 걷기 구간의 합
      assert.equal(r.transfers, r.legs.filter((l) => l[0] !== 'walk').length - 1, r.label);
    }
  }
  // 고루 들어 있다.
  const kinds = new Set(data.scenarios.map((s) => s.kind));
  for (const kind of ['환승이 늘어나는 빠른 길', '조금만 빠른 길', '막차가 끊긴 길', '더 비싼 길', '약속 시각에 늦는 경우']) assert.ok(kinds.has(kind), kind);
  assert.doesNotMatch(fs.readFileSync(compare.FILE, 'utf8'), /"(lat|lng|x|y)"|\d{2,3}\.\d{4,}/); // 좌표 없음
  assert.match(data.note, /지어낸 값/);
});

test('(가) 더 빠르면 무조건 바꾸기: 1분만 빨라도 바꾸고, 기준·규칙·막차를 보지 않는다', () => {
  assert.deepStrictEqual(compare.totals(rows, 'naive'), { switched: 11, broken: 6, ended: 2, avgDiffMin: -6.6 });
  assert.deepStrictEqual([row(2).naive.switched, row(2).naive.diffMin], [true, -1]);
  assert.equal(row(3).naive.switched, false); // 더 빠른 길이 없으면 그대로
  assert.deepStrictEqual(rows.filter((r) => r.naive.ended).map((r) => r.id), [5, 6]);
  assert.deepStrictEqual(rows.filter((r) => r.naive.broken.length > 0).map((r) => [r.id, r.naive.broken[0]]), [[1, '환승이 늘어남'], [7, '더 비쌈'], [8, '내 규칙: 더 비쌈'], [9, '걷기가 늘어남'], [11, '환승이 늘어남'], [12, '내 규칙: 5분 넘게 빠르지 않음']]);
});

test('(나) 우리 규칙: 3분, 지금 기준, 내 규칙, 막차, 약속 시각을 지켜서 바꾼다', () => {
  assert.deepStrictEqual(compare.totals(rows, 'ours'), { switched: 5, broken: 0, ended: 0, avgDiffMin: -1.7 });
  assert.deepStrictEqual(rows.filter((r) => r.ours.switched).map((r) => [r.id, r.ours.label, r.ours.diffMin]), [
    [4, '급행버스 41번', -10], // 정말 빠른 길은 둘 다 바꾼다
    [6, '급행버스 61번', -7], // 막차가 끊겼을 수 있는 길(15분 빠름) 대신 탈 수 있는 길
    [8, '지하철 가상 1호선 → 버스 82번', -4], // 내 규칙에 걸리는 비싼 길 대신 값이 같은 길
    [9, '버스 91번', 3], // 걷기 적게: 3분 느려도 220m 덜 걷는 길
    [10, '버스 101번', -2], // 늦는 중이면 2분이라도 빨리 가는 길
  ]);
  // 우리 규칙이 손해를 보는 상황도 그대로 나온다: 환승 적게 기준 때문에 제때 가는 길(환승 1번)로 바꾸지 않아 5분 늦는다.
  assert.deepStrictEqual([row(11).ours.switched, row(11).naive.diffMin], [false, -7]);
});

test('채점(기준을 어겼는지)은 거르는 코드와 따로 한다', () => {
  const cur = { totalMin: 30, transfers: 0, walkM: 300, fare: 1500 };
  const sc = (criterion, rules = []) => ({ criterion, rules });
  const other = { totalMin: 26, transfers: 1, walkM: 500, fare: 1900 };
  assert.deepStrictEqual(compare.broken(sc('fast'), cur, other), []);
  assert.deepStrictEqual(compare.broken(sc('transfers'), cur, other), ['환승이 늘어남']);
  assert.deepStrictEqual(compare.broken(sc('walk'), cur, other), ['걷기가 늘어남']);
  assert.deepStrictEqual(compare.broken(sc('fare'), cur, { ...other, fare: null }), ['더 비쌈']); // 요금을 모르는 길도 "요금 싸게"에는 맞지 않는다
  assert.deepStrictEqual(compare.broken(sc('fast', ['noMoreTransfers', 'noMoreWalk', 'noPricier', 'minGain']), cur, other).length, 4);
  assert.deepStrictEqual(compare.broken(sc('fast', ['minGain']), cur, { ...other, totalMin: 24 }), []);
});

test('표에는 네 줄(바꾼 횟수, 어긴 바꿈, 막차, 평균 시간 차이)과 상황 12줄이 나온다', () => {
  const text = compare.report(rows);
  assert.match(text, /\| 바꾼 횟수 \| 11번 \| 5번 \|/);
  assert.match(text, /\| 기준이나 내 규칙을 어긴 바꿈 \| 6번 \| 0번 \|/);
  assert.match(text, /\| 막차가 끊겼을 수 있는 길로 바꾼 횟수 \| 2번 \| 0번 \|/);
  assert.match(text, /\| 평균 걸린 시간 차이 \(지금 길과 견줌\) \| 6\.6분 빠름 \| 1\.7분 빠름 \|/);
  assert.equal(text.split('\n').filter((line) => /^\| \d+ \|/.test(line)).length, 12);
});

test('터미널에는 칸을 맞춘 글로 찍는다: 요약 네 줄과 상황 12줄, 모든 줄이 100칸 안이고 마크다운 표가 아니다', () => {
  const lines = compare.plain(rows).split('\n');
  assert.ok(lines.every((line) => compare.width(line) <= 100), lines.find((line) => compare.width(line) > 100));
  assert.ok(lines.every((line) => !line.includes('|')));
  const summary = lines.slice(3, 7).map((line) => line.trim().split(/\s{2,}/));
  assert.deepStrictEqual(summary, [['바꾼 횟수', '11번', '5번'], ['기준이나 내 규칙을 어긴 바꿈', '6번', '0번'], ['막차가 끊겼을 수 있는 길로 바꾼 횟수', '2번', '0번'], ['평균 걸린 시간 차이 (지금 길과 견줌)', '6.6분 빠름', '1.7분 빠름']]);
  const body = lines.filter((line) => /^\s*\d+\s{2}/.test(line)).map((line) => line.trim().split(/\s{2,}/));
  assert.equal(body.length, 12);
  assert.deepStrictEqual(body[0], ['1', '환승이 늘어나는 빠른 길 (환승 적게)', '12분 빠름 · 기준 어김', '그대로']);
  assert.deepStrictEqual(body[5], ['6', '막차가 끊긴 길 (빠르게)', '15분 빠름 · 막차 끊겼을 수 있음', '7분 빠름']);
  assert.deepStrictEqual(body[7], ['8', '더 비싼 길 (빠르게 · 내 규칙)', '6분 빠름 · 내 규칙 어김', '4분 빠름']);
  assert.deepStrictEqual(body[8][3], '3분 느림');
  // 칸 맞추기: 한글은 두 칸으로 세고, 넘치면 …로 줄인다.
  assert.deepStrictEqual([compare.width('가a'), compare.fit('가나다라', 5), compare.fit('ab', 4, true), compare.width(compare.fit('가나다라마', 6))], [3, '가나…', '  ab', 6]);
  assert.match(lines[lines.length - 1], /실제 효과의 증명은 아닙니다/);
});

test('AI 일관성 재기: 처음 답이 칩의 범위 안이었는지와 걸린 시간을 센다 (가짜 AI)', async () => {
  let n = 0;
  const answers = [{ criterion: 'walk', walkMaxM: 300, transferMax: 1 }, { criterion: 'fast', walkMaxM: null, transferMax: null }, { criterion: 'transfers', walkMaxM: null, transferMax: 0 }];
  const askAi = async () => ({ ok: true, output: answers[Math.min(n++, 2)] });
  const out = await compare.measureChip('짐이 많아요', 2, { askAi });
  // 첫 번째: 바로 범위 안. 두 번째: 벗어나서(fast) 한 번 다시 물었으므로 "처음 답이 범위 안"이 아니다.
  assert.deepStrictEqual([out.inRange, out.runs.map((r) => [r.inRange, r.asks, r.text]), out.allowed], [1, [[true, 1, '걷기 적게 · 걷기 300m 이하 · 환승 1번 이하'], [false, 2, '환승 적게 · 환승 0번 이하']], ['걷기 적게', '환승 적게']]);
  assert.match(compare.aiReport([out]), /\| 짐이 많아요 \| 걷기 적게 또는 환승 적게 \| 1\/2번 \|/);
  const plainLines = compare.aiPlain([out]).split('\n');
  assert.ok(plainLines.every((line) => compare.width(line) <= 100 && !line.includes('|')));
  assert.match(plainLines[2], /^짐이 많아요\s+걷기 적게 또는 환승 적게\s+1\/2번\s+평균/);
});
