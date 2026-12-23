'use strict';
// 비교 실험: "더 빠른 길이 나오면 무조건 바꾸기"(가)와 "우리 규칙"(나)을 같은 가상 상황 12개에 돌려 견준다.
//   node compare.js        칸을 맞춘 글로 결과를 낸다(터미널 100칸 안). AI와 길찾기를 부르지 않고 코드만으로 계산한다.
//   node compare.js --md   문서에 넣을 마크다운 표로 낸다.
//   node compare.js --ai   위 표에 더해, 오늘 사정 칩 두 개를 진짜 AI로 다섯 번씩 돌려 일관성을 잰다(claude -p 를 10번 부른다).
// 자료는 data/compare.json 의 가상 상황이다. 우리가 만든 상황이라 실제 효과의 증명은 아니다.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const trip = require('./lib/trip');
const criteria = require('./lib/criteria');

const FILE = path.join(__dirname, 'data', 'compare.json');
const toMin = (clock) => { const [h, m] = clock.split(':').map(Number); return h * 60 + m; };

// 자료의 길 하나를 코드가 쓰는 모양으로 바꾼다. 걸리는 시간은 구간의 분을 더한 값이다.
function toRoute(raw) {
  const legs = raw.legs.map(([type, min, what]) => (type === 'walk'
    ? { type, min, distanceM: what, line: '걷기', lanes: [] }
    : { type, min, line: what, lanes: [what], from: '', to: '', stops: 0 }));
  return { label: raw.label, totalMin: legs.reduce((sum, leg) => sum + leg.min, 0), transfers: raw.transfers, walkM: raw.walkM, fare: raw.fare, signature: `sig:${raw.label}`, legs };
}

// 상황 하나를 읽는다: 지금 가는 길, 다른 길들, 시각. 막차 표시는 우리 코드(lib/trip.js)의 판단을 그대로 쓴다.
function load(sc) {
  const nowMin = toMin(sc.clock);
  const marked = trip.markLastRides([sc.current, ...sc.others].map(toRoute), nowMin);
  const find = (label) => marked.find((r) => r.label === label);
  return { nowMin, current: find(sc.current.label), others: sc.others.map((o) => find(o.label)), deadlineAt: sc.deadline ? toMin(sc.deadline) : null };
}

// (가) 더 빠른 길이 나오면 무조건 바꾸기: 다른 길 가운데 가장 빠른 길이 1분이라도 빠르면 바꾼다. 기준, 규칙, 막차를 보지 않는다.
function naive(sc) {
  const { current, others } = load(sc);
  const best = [...others].sort((a, b) => a.totalMin - b.totalMin)[0];
  return best && best.totalMin < current.totalMin ? best : null;
}

// (나) 우리 규칙: 3분, 지금 기준, 내 규칙, 막차, 약속 시각(lib/criteria.js 의 candidates). 후보가 있으면 맨 앞 후보로 바꾼다고 본다.
//   실제 앱에서는 이 후보들 가운데 AI가 하나를 권하거나 "그대로 가기"를 권하고, 사람이 승인해야 바뀐다. 여기서는 AI와 사람 없이 코드의 거르기만 잰다.
function ours(sc) {
  const { nowMin, current, others, deadlineAt } = load(sc);
  const c = { criterion: sc.criterion, walkMaxM: null, transferMax: null };
  const found = criteria.candidates({ route: current, setAtMin: nowMin }, [current, ...others], nowMin, c, { deadlineAt, rules: sc.rules });
  return found.list.length > 0 ? found.list[0].route : null;
}

// 바꾼 길이 "지금 기준"이나 "내 규칙"을 어기는지. 거르는 코드와 따로, 여기서 직접 견준다(같은 코드로 채점하지 않으려고).
// 돌려주는 것: 어긴 것의 글 목록 (없으면 빈 목록)
function broken(sc, current, chosen) {
  const why = [];
  const gain = current.totalMin - chosen.totalMin;
  const pricier = chosen.fare === null || chosen.fare > current.fare;
  if (sc.criterion === 'transfers' && chosen.transfers > current.transfers) why.push('환승이 늘어남');
  if (sc.criterion === 'walk' && chosen.walkM > current.walkM) why.push('걷기가 늘어남');
  if (sc.criterion === 'fare' && pricier) why.push('더 비쌈');
  if (sc.rules.includes('noMoreTransfers') && chosen.transfers > current.transfers) why.push('내 규칙: 환승이 늘어남');
  if (sc.rules.includes('noMoreWalk') && chosen.walkM > current.walkM) why.push('내 규칙: 걷기가 늘어남');
  if (sc.rules.includes('noPricier') && chosen.fare !== null && chosen.fare > current.fare) why.push('내 규칙: 더 비쌈');
  if (sc.rules.includes('minGain') && gain <= criteria.NUM.ruleGainMin) why.push(`내 규칙: ${criteria.NUM.ruleGainMin}분 넘게 빠르지 않음`);
  return why;
}

// 상황마다 두 방식의 결과를 낸다.
function runAll(scenarios) {
  return scenarios.map((sc) => {
    const { current } = load(sc);
    const row = { id: sc.id, kind: sc.kind, title: sc.title, criterion: criteria.LABELS[sc.criterion], rules: sc.rules.map((k) => criteria.RULES[k].label), clock: sc.clock, deadline: sc.deadline, currentMin: current.totalMin };
    for (const [name, pick] of [['naive', naive], ['ours', ours]]) {
      const chosen = pick(sc);
      row[name] = chosen
        ? { switched: true, label: chosen.label, diffMin: chosen.totalMin - current.totalMin, broken: broken(sc, current, chosen), ended: Boolean(chosen.ended) }
        : { switched: false, label: '', diffMin: 0, broken: [], ended: false };
    }
    return row;
  });
}

// 표의 숫자. diffMin: 지금 길과 견준 걸리는 시간의 차이(음수면 빨라짐)를 12개 상황에 대해 평균한 값.
function totals(rows, name) {
  const list = rows.map((r) => r[name]);
  const sum = list.reduce((a, x) => a + x.diffMin, 0);
  return {
    switched: list.filter((x) => x.switched).length,
    broken: list.filter((x) => x.broken.length > 0).length,
    ended: list.filter((x) => x.ended).length,
    avgDiffMin: Math.round((sum / rows.length) * 10) / 10,
  };
}

const diffText = (min) => (min === 0 ? '0분' : `${Math.abs(min)}분 ${min < 0 ? '빠름' : '느림'}`);

// 마크다운 표 두 개(요약, 상황별)를 글로 만든다.
function report(rows) {
  const a = totals(rows, 'naive');
  const b = totals(rows, 'ours');
  const cell = (x) => (x.switched ? `${x.label} (${diffText(x.diffMin)})${x.ended ? ' · 막차 끊겼을 수 있음' : ''}${x.broken.length > 0 ? ` · ${x.broken.join(', ')}` : ''}` : '그대로');
  return [
    `가상 상황 ${rows.length}개`,
    '',
    '| | (가) 더 빠르면 무조건 바꾸기 | (나) 우리 규칙 |',
    '| --- | --- | --- |',
    `| 바꾼 횟수 | ${a.switched}번 | ${b.switched}번 |`,
    `| 기준이나 내 규칙을 어긴 바꿈 | ${a.broken}번 | ${b.broken}번 |`,
    `| 막차가 끊겼을 수 있는 길로 바꾼 횟수 | ${a.ended}번 | ${b.ended}번 |`,
    `| 평균 걸린 시간 차이 (지금 길과 견줌) | ${diffText(a.avgDiffMin)} | ${diffText(b.avgDiffMin)} |`,
    '',
    '| 번호 | 상황 | 지금 기준 · 내 규칙 | 시각 | 지금 길 | (가) | (나) |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.id} | ${r.title} | ${[r.criterion, ...r.rules].join(' · ')} | ${r.clock}${r.deadline ? ` (${r.deadline}까지)` : ''} | ${r.currentMin}분 | ${cell(r.naive)} | ${cell(r.ours)} |`),
  ].join('\n');
}

// ── 터미널용 글 ──
// 한글은 터미널에서 두 칸을 차지하므로 글자 수가 아니라 칸 수로 맞춘다.
const WIDTH = 100;
const cols = (ch) => (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1);
const width = (text) => [...String(text)].reduce((sum, ch) => sum + cols(ch), 0);
// 칸 수에 맞춰 자르고(넘치면 끝에 …) 빈칸으로 채운다. right: 오른쪽으로 붙이기
function fit(text, size, right = false) {
  let out = String(text);
  if (width(out) > size) {
    const chars = [...out];
    out = '';
    for (const ch of chars) { if (width(out) + cols(ch) > size - 1) break; out += ch; }
    out += '…';
  }
  const pad = ' '.repeat(Math.max(0, size - width(out)));
  return right ? pad + out : out + pad;
}

// 한 칸에 적을 짧은 글: "그대로", "12분 빠름 · 기준 어김", "15분 빠름 · 막차 끊겼을 수 있음"
function shortCell(x) {
  if (!x.switched) return '그대로';
  return [diffText(x.diffMin), x.broken.length > 0 ? (x.broken[0].startsWith('내 규칙') ? '내 규칙 어김' : '기준 어김') : '', x.ended ? '막차 끊겼을 수 있음' : ''].filter(Boolean).join(' · ');
}

// 터미널에 찍을 글: 요약 네 줄, 그 아래에 상황마다 한 줄(번호, 상황, 가, 나). 모든 줄이 100칸 안에 들어온다.
function plain(rows) {
  const a = totals(rows, 'naive');
  const b = totals(rows, 'ours');
  const L = 38; // 요약의 이름 칸
  const C = 20; // 요약의 값 칸
  const sum = (name, x, y) => `${fit(name, L)}${fit(x, C, true)}${fit(y, C, true)}`;
  const T = [4, 40, 32, 18]; // 번호, 상황, (가), (나)
  const line = (id, title, x, y) => [fit(id, T[0], true), fit(title, T[1]), fit(x, T[2]), fit(y, T[3])].join('  ').trimEnd();
  return [
    `비교 실험 · 가상 상황 ${rows.length}개 · AI 없이 코드만으로 계산`,
    '',
    sum('', '(가) 무조건 바꾸기', '(나) 우리 규칙'),
    sum('바꾼 횟수', `${a.switched}번`, `${b.switched}번`),
    sum('기준이나 내 규칙을 어긴 바꿈', `${a.broken}번`, `${b.broken}번`),
    sum('막차가 끊겼을 수 있는 길로 바꾼 횟수', `${a.ended}번`, `${b.ended}번`),
    sum('평균 걸린 시간 차이 (지금 길과 견줌)', diffText(a.avgDiffMin), diffText(b.avgDiffMin)),
    '',
    line('번호', '상황', '(가) 무조건 바꾸기', '(나) 우리 규칙'),
    '─'.repeat(WIDTH),
    ...rows.map((r) => line(r.id, `${r.kind} (${[r.criterion, ...(r.rules.length > 0 ? ['내 규칙'] : [])].join(' · ')})`, shortCell(r.naive), shortCell(r.ours))),
    '',
    '우리가 만든 가상 상황이라 실제 효과의 증명은 아닙니다. 문서용 표: node compare.js --md',
  ].join('\n');
}

// AI 일관성을 터미널에 찍을 글
function aiPlain(results) {
  const line = (a, b, c, d) => [fit(a, 14), fit(b, 26), fit(c, 10), fit(d, 44)].join('  ').trimEnd();
  return [
    line('칩', '고를 수 있는 기준', '범위 안', '걸린 시간 · AI가 낸 기준'),
    '─'.repeat(WIDTH),
    ...results.map((r) => line(r.note, r.allowed.join(' 또는 '), `${r.inRange}/${r.runs.length}번`, `평균 ${r.avgSeconds}초 · ${[...new Set(r.runs.map((x) => x.text))].join(' / ')}`)),
  ].join('\n');
}

// ── AI 일관성 ──
// 칩 하나를 times 번 돌린다. 처음 답이 그 칩의 허용 범위 안이었는지(다시 묻지 않았는지)와 걸린 시간을 적는다.
// 기록은 임시 폴더에 남긴다(output/ 을 건드리지 않는다). AI에게는 칩의 글만 간다.
async function measureChip(note, times, deps = {}) {
  const criteriaAgent = require('./lib/criteria-agent');
  const askAi = deps.askAi || require('./lib/ai').ask;
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-compare-')), 'agent.jsonl');
  const runs = [];
  for (let i = 0; i < times; i++) {
    const out = await criteriaAgent.run({ note, mode: 'compare', allowed: criteria.allowedFor(note) }, { askAi, logFile });
    runs.push({
      inRange: Boolean(out.proposal) && out.asks === 1 && !out.fallback, // 처음 답이 범위 안
      text: out.proposal ? criteria.describe(out.proposal) : `답 없음 (${out.failure})`,
      asks: out.asks, fallback: out.fallback, seconds: Math.round(out.totalMs / 100) / 10,
    });
  }
  const secs = runs.map((r) => r.seconds);
  return { note, allowed: criteria.allowedFor(note).map((k) => criteria.LABELS[k]), runs, inRange: runs.filter((r) => r.inRange).length, avgSeconds: Math.round((secs.reduce((a, s) => a + s, 0) / secs.length) * 10) / 10, minSeconds: Math.min(...secs), maxSeconds: Math.max(...secs) };
}

function aiReport(results) {
  return [
    '| 칩 | 고를 수 있는 기준 | 처음 답이 범위 안 | 걸린 시간 (평균 · 가장 짧음~가장 긺) | AI가 낸 기준 |',
    '| --- | --- | --- | --- | --- |',
    ...results.map((r) => `| ${r.note} | ${r.allowed.join(' 또는 ')} | ${r.inRange}/${r.runs.length}번 | ${r.avgSeconds}초 · ${r.minSeconds}~${r.maxSeconds}초 | ${[...new Set(r.runs.map((x) => x.text))].map((text) => `${text} (${r.runs.filter((x) => x.text === text).length}번)`).join(' / ')} |`),
  ].join('\n');
}

async function main() {
  const { scenarios } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const md = process.argv.includes('--md'); // 문서에 넣을 마크다운 표
  console.log((md ? report : plain)(runAll(scenarios)));
  if (process.argv.includes('--ai')) {
    console.log('\nAI 일관성: 칩마다 5번 (진짜 AI를 부릅니다. 30초쯤 걸립니다)\n');
    const results = [];
    for (const note of ['짐이 많아요', '급해요']) results.push(await measureChip(note, 5));
    console.log((md ? aiReport : aiPlain)(results));
  }
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { WIDTH, width, fit, plain, aiPlain, FILE, toRoute, load, naive, ours, broken, runAll, totals, report, measureChip, aiReport };
