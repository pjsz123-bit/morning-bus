'use strict';
// 요금, 홈 화면에 추가, 휴대폰에서 들어오는 길(터널 주소). 진짜 길찾기와 진짜 AI는 부르지 않는다. 이름과 좌표는 모두 가상이다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const trip = require('../lib/trip');
const tripAgent = require('../lib/trip-agent');
const odsay = require('../lib/odsay');
const app = require('../server');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'morning-bus-phone-'));
// 길찾기 응답 모양의 가짜 길 하나. fare: { payment } 는 시내 길, { totalPayment } 는 다른 도시 길, {} 는 요금 없음.
const busPath = (no, min, fare = {}) => ({ pathType: 2, info: { totalTime: min, totalWalk: 200, ...fare }, subPath: [
  { trafficType: 3, sectionTime: 2, distance: 200 },
  { trafficType: 2, sectionTime: min - 2, stationCount: 4, lane: [{ busNo: no }], startName: '가상정류장', endName: '가상마을' },
] });
const railPath = (min, fare = {}) => ({ pathType: 11, info: { totalTime: min, ...fare }, subPath: [
  { trafficType: 4, trainType: 3, sectionTime: min, startName: '가상중앙', endName: '나라중앙', payment: 18200 },
] });
const parse = (...paths) => odsay.parseRoutes({ result: { path: paths } });

// ── 요금 (코드만) ──

test('요금: 시내 길은 payment, 다른 도시 길은 totalPayment 를 읽는다. 없거나 0이면 모르는 것으로 둔다', () => {
  assert.equal(parse(busPath('7', 30, { payment: 1650 }))[0].fare, 1650);
  assert.equal(parse(railPath(160, { totalPayment: 18200 }))[0].fare, 18200);
  assert.equal(parse(busPath('7', 30))[0].fare, null);
  assert.equal(parse(busPath('7', 30, { payment: 0 }))[0].fare, null);
  assert.equal(parse(busPath('7', 30, { payment: '많이' }))[0].fare, null);
});

test('요금: 글로 바꾸기와 차이 계산은 코드가 한다. 한쪽이라도 모르면 빈 글이다', () => {
  assert.equal(trip.fareText(3400), '요금 3,400원');
  assert.equal(trip.fareText(null), '');
  assert.equal(trip.fareText(0), '');
  assert.equal(trip.fareDiffText(1650, 2650), '1,000원 비쌈');
  assert.equal(trip.fareDiffText(1650, 1500), '150원 쌈');
  assert.equal(trip.fareDiffText(1650, 1650), '요금 같음');
  assert.equal(trip.fareDiffText(null, 1650), '');
  assert.equal(trip.fareDiffText(1650, null), '');
});

test('요금: 다른 도시 길은 출발역까지의 요금과 기차 요금을 더한다. 걸어가면 기차 요금만, 한쪽을 모르면 요금을 뺀다', () => {
  const rail = parse(railPath(160, { totalPayment: 18200 }))[0];
  const bus = parse(busPath('1', 12, { payment: 1500 }))[0];
  const busNoFare = parse(busPath('1', 12))[0];
  assert.equal(trip.combine(bus, rail).fare, 19700);
  assert.equal(trip.combine(null, rail).fare, 18200);
  assert.equal(trip.combine(busNoFare, rail).fare, null);
  assert.equal(trip.combine(bus, parse(railPath(160))[0]).fare, null);
  assert.equal(trip.summary(trip.combine(bus, rail)).fare, 19700);
});

test('요금: AI에게는 요금과 코드가 계산한 차이를 글로 넘긴다. 요금을 모르는 길에는 요금 칸이 없다', () => {
  const [slow, fast, unknown] = [parse(busPath('55', 30, { payment: 1650 }))[0], parse(busPath('900', 20, { payment: 2650 }))[0], parse(busPath('3', 24))[0]];
  const found = trip.candidates({ route: slow, setAtMin: 0 }, [slow, fast, unknown], 0);
  assert.deepStrictEqual(found.list.map((c) => [c.route.label, c.gainMin, c.fareDiff]), [['버스 900번', 10, '1,000원 비쌈'], ['버스 3번', 6, '']]);
  const sent = JSON.parse(tripAgent.buildPrompt(found.current, found.list));
  assert.equal(sent['지금 가는 길'].요금, '1,650원');
  assert.deepStrictEqual([sent.후보[0].요금, sent.후보[0]['요금 차이']], ['2,650원', '1,000원 비쌈']);
  assert.equal('요금' in sent.후보[1], false);
  assert.equal('요금 차이' in sent.후보[1], false);
  assert.match(tripAgent.SYSTEM_PROMPT, /요금을 직접 계산하지 않는다/);
});

// ── 서버 ──

test('서버: 요금, 홈 화면, 휴대폰', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const port = app.server.address().port;
  const local = `${app.HOST}:${port}`;
  const TUNNEL = 'quiet-river-example.trycloudflare.com';
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  // 주소(Host)를 골라서 부른다. 터널로 들어온 요청은 Host 가 터널 주소다.
  const call = (method, url, { host = local, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: app.HOST, port, path: url, method, headers: { Host: host, ...(body ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 글자나 그림 */ }
        resolve({ status: res.statusCode, type: res.headers['content-type'], buf, text: buf.toString('utf8'), body: json });
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const post = (url, body, host) => call('POST', url, { host, body: body || {} });

  let clock = Date.parse('2026-12-23T18:00:00+09:00');
  let aiCalls = [];
  const reset = (outputs = []) => {
    const dir = tmpDir();
    app.resetTrip('replay');
    app.resetTrip('live');
    app.deps.phone = false;
    app.deps.outputDir = dir;
    app.deps.placesFile = path.join(dir, 'places.json');
    app.deps.homeFile = path.join(dir, 'home.json');
    app.deps.now = () => clock;
    aiCalls = [];
    app.deps.askAi = async (request) => {
      const output = outputs[Math.min(aiCalls.length, outputs.length - 1)];
      aiCalls.push(request);
      return output ? { ok: true, output } : { ok: false, reason: 'AI가 답하지 못했습니다' };
    };
    return dir;
  };
  const state = async (mode, host) => (await call('GET', `/api/trip/state?mode=${mode}`, { host })).body;
  const waitDone = async (mode, host) => {
    for (let i = 0; i < 200; i++) {
      const view = await state(mode, host);
      if (view.agent && view.agent.status === 'done') return view;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Agent가 끝나지 않았습니다');
  };
  // 재생을 네 번째 상황(급행버스 900번)까지 넘긴다.
  const toFourth = async (host) => {
    await post('/api/trip/search', { mode: 'trip-replay', q: '아무거나' }, host);
    await post('/api/trip/choose', { mode: 'trip-replay', id: 0 }, host);
    const first = await state('trip-replay', host);
    await post('/api/trip/replay/next', { mode: 'trip-replay' }, host);
    await post('/api/trip/replay/next', { mode: 'trip-replay' }, host);
    await waitDone('trip-replay', host);
    await post('/api/trip/replay/next', { mode: 'trip-replay' }, host);
    return { first, fourth: await waitDone('trip-replay', host) };
  };
  const PICK_A = { choice: 'A', reason: '갈아타지 않고 7분 빨라서', rejected: [] };

  await t.test('요금(재생): 결과 카드와 Agent 제안에 요금이 나오고, AI에게는 코드가 계산한 차이가 간다', async () => {
    reset([PICK_A]);
    const { first, fourth } = await toFourth();
    assert.equal(first.card.fare, '요금 1,650원');
    assert.equal(fourth.card.fare, '요금 1,650원');
    const p = fourth.agent.proposal;
    assert.deepStrictEqual([p.label, p.fare, p.fareDiff], ['버스 900번', '요금 1,900원', '250원 비쌈']);
    const sent = JSON.parse(aiCalls[aiCalls.length - 1].prompt);
    assert.equal(sent['지금 가는 길'].요금, '1,650원');
    assert.deepStrictEqual(sent.후보.map((c) => [c.노선, c.요금, c['요금 차이']]), [['버스 900번', '1,900원', '250원 비쌈'], ['버스 12번 → 지하철 가상 2호선 → 버스 3번', '1,650원', '요금 같음']]);
    // 승인하면 카드의 요금도 바뀐 길의 요금이 된다.
    await post('/api/decision', { mode: 'trip-replay', proposalId: fourth.agent.id, decision: 'approved' });
    assert.equal((await state('trip-replay')).card.fare, '요금 1,900원');
  });

  // 진짜 길찾기 코드(하루 25번, 3분 쉬기)를 그대로 쓰고, 바깥으로 나가는 부분만 가짜로 바꾼다.
  const HOME = { lat: 10.05, lng: 20.05 };
  const at = (m) => ({ mode: 'trip', lat: 10.0 + m / 111195, lng: 20.0 });
  const realSearch = (dir, paths) => {
    const files = { usage: path.join(dir, 'usage.json'), cache: path.join(dir, 'cache.json'), sample: path.join(dir, 'sample.json') };
    const calls = [];
    app.deps.searchRoutes = (query, opts = {}) => odsay.searchRoutes(query, {
      ...opts, files, key: 'test-key', useSample: false, now: () => clock,
      fetchJson: async () => { calls.push(1); return { result: { path: paths } }; },
    });
    return { calls, used: () => JSON.parse(fs.readFileSync(files.usage, 'utf8')).count, setUsed: (count) => fs.writeFileSync(files.usage, JSON.stringify({ ...JSON.parse(fs.readFileSync(files.usage, 'utf8')), count })) };
  };
  const goHome = async (host) => {
    await post('/api/trip/home', HOME, host);
    await post('/api/trip/shortcut', { mode: 'trip', which: 'home' }, host);
  };

  await t.test('요금(실시간): 요금이 없는 길은 카드에 요금을 넣지 않는다', async () => {
    const dir = reset();
    realSearch(dir, [busPath('7', 30)]);
    await goHome();
    const view = (await post('/api/trip/position', at(0))).body;
    assert.equal(view.card.summary, '버스 7번 · 환승 0번 · 걷기 200m');
    assert.equal(view.card.fare, '');
  });

  await t.test('홈 화면에 추가: 설정 파일과 아이콘을 이 서버가 주고, 화면에 아이폰과 안드로이드용 표시가 있다', async () => {
    reset();
    const manifest = await call('GET', '/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    assert.match(manifest.type, /^application\/manifest\+json/);
    assert.deepStrictEqual([manifest.body.name, manifest.body.display, manifest.body.start_url, manifest.body.scope], ['길 안내', 'standalone', '/', '/']);
    assert.ok(manifest.body.icons.some((i) => i.sizes === '192x192') && manifest.body.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    // 아이콘은 모두 이 서버에 있고, 크기가 적힌 대로인 PNG 다. (PNG 의 17~24번째 바이트가 가로와 세로)
    const sizes = { '/icons/icon-192.png': 192, '/icons/icon-512.png': 512, '/icons/apple-touch-icon.png': 180 };
    for (const icon of manifest.body.icons) assert.ok(sizes[icon.src], icon.src);
    for (const [url, size] of Object.entries(sizes)) {
      const res = await call('GET', url);
      assert.deepStrictEqual([res.status, res.type, res.buf.subarray(1, 4).toString(), res.buf.readUInt32BE(16), res.buf.readUInt32BE(20)], [200, 'image/png', 'PNG', size, size], url);
    }
    const html = (await call('GET', '/')).text;
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials">/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
    assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png">/);
    assert.match(html, /viewport-fit=cover/);
  });

  await t.test('휴대폰: 평소에는 터널 주소로 온 요청을 거절한다. PHONE=1 일 때만 trycloudflare.com 주소를 받고, 비슷하게 꾸민 주소는 거절한다', async () => {
    reset();
    assert.equal((await call('GET', '/', { host: TUNNEL })).status, 403);
    assert.equal((await post('/api/trip/search', { mode: 'trip-replay', q: '아무거나' }, TUNNEL)).status, 403);
    app.deps.phone = true;
    assert.equal((await call('GET', '/', { host: TUNNEL })).status, 200);
    assert.equal((await call('GET', '/', { host: TUNNEL.toUpperCase() })).status, 200);
    assert.equal((await call('GET', '/')).status, 200); // 내 컴퓨터 주소는 그대로 된다
    for (const bad of ['example.com', 'trycloudflare.com', `${TUNNEL}.example.com`, `example.com/${TUNNEL}`, `a.b.trycloudflare.com`, `${TUNNEL}:${port}`]) {
      assert.equal((await call('GET', '/', { host: bad })).status, 403, bad);
    }
    app.deps.phone = false;
    assert.equal((await call('GET', '/', { host: TUNNEL })).status, 403);
  });

  await t.test('휴대폰: 터널로 들어온 요청도 승인 없이는 계획을 바꾸지 못하고, 승인하면 바뀐다. 승인 기록이 남는다', async () => {
    const dir = reset([PICK_A]);
    app.deps.phone = true;
    const { fourth } = await toFourth(TUNNEL);
    const before = fourth.card.headline;
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: fourth.agent.id }, TUNNEL)).status, 403);
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: 'made-up' }, TUNNEL)).status, 403);
    assert.equal((await state('trip-replay', TUNNEL)).card.headline, before);
    assert.equal((await state('trip-replay')).card.headline, before); // 컴퓨터에서 봐도 같은 계획이다
    assert.equal((await post('/api/decision', { mode: 'trip-replay', proposalId: fourth.agent.id, decision: 'approved' }, TUNNEL)).status, 200);
    assert.equal((await state('trip-replay', TUNNEL)).card.headline, '가상마을역까지 17분');
    const log = fs.readFileSync(path.join(dir, 'approvals.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(log.filter((r) => r.decision === 'approved').length, 1);
    // 거절한 뒤에는 터널로도 바꾸지 못한다.
    reset([PICK_A]);
    app.deps.phone = true;
    const again = (await toFourth(TUNNEL)).fourth;
    await post('/api/decision', { mode: 'trip-replay', proposalId: again.agent.id, decision: 'rejected' }, TUNNEL);
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: again.agent.id }, TUNNEL)).status, 403);
    assert.equal((await state('trip-replay', TUNNEL)).card.headline, again.card.headline);
  });

  await t.test('휴대폰: 터널과 컴퓨터가 하루 25번과 3분 쉬기를 함께 쓴다 (횟수는 서버가 한 군데에서 센다)', async () => {
    const dir = reset();
    app.deps.phone = true;
    const search = realSearch(dir, [busPath('7', 30, { payment: 1500 })]);
    await goHome(TUNNEL);
    const first = (await post('/api/trip/position', at(0), TUNNEL)).body; // 터널에서 한 번
    assert.equal(first.card.headline, '집까지 30분');
    assert.equal(search.used(), 1);
    // 바로 컴퓨터에서 400m 움직임: 터널에서 쓴 직후라 3분 쉬기에 걸린다. 횟수는 늘지 않는다.
    const soon = (await post('/api/trip/position', at(400))).body;
    assert.match(JSON.stringify(soon), /3분을 쉽니다/);
    assert.deepStrictEqual([search.used(), search.calls.length], [1, 1]);
    // 터널에서 해도 똑같이 걸린다.
    await post('/api/trip/position', at(800), TUNNEL);
    assert.deepStrictEqual([search.used(), search.calls.length], [1, 1]);
    // 4분 뒤 컴퓨터에서: 두 번째로 센다.
    clock += 4 * 60000;
    await post('/api/trip/position', at(1200));
    assert.deepStrictEqual([search.used(), search.calls.length], [2, 2]);
    // 오늘 25번을 다 썼으면 터널에서도 멈춘다. 바깥으로 나가지 않는다.
    search.setUsed(25);
    clock += 4 * 60000;
    const stopped = (await post('/api/trip/position', at(1600), TUNNEL)).body;
    assert.match(stopped.message.text, /25번 써서 멈췄습니다/);
    assert.equal(search.calls.length, 2);
    assert.equal(stopped.card.headline, '집까지 30분'); // 보던 계획은 그대로
  });
});
