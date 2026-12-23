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
const net = require('../public/net');
const gate = require('../lib/gate');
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
  assert.equal(trip.fareText(3400), '요금 3,400원부터');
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

// ── 로그인이 풀린 경우와 서버가 꺼진 경우 (코드만) ──

test('휴대폰: 401 을 받으면 번호 입력 화면으로 보내고, 터널이 막았으면 새로 고침을, 서버가 꺼졌으면 서버 안내를 보여 준다', () => {
  const html = 'text/html; charset=utf-8';
  // 정상: /api 의 답은 JSON 이다. (서버가 JSON 으로 알리는 오류도 정상 응답이다)
  assert.equal(net.classify({ type: 'basic', status: 200, contentType: 'application/json; charset=utf-8' }), null);
  assert.equal(net.classify({ type: 'basic', status: 500, contentType: 'application/json; charset=utf-8' }), null);
  // 401: 접속 번호를 통과한 쿠키가 없다 → 번호 입력 화면으로 바로 보낸다(go)
  for (const got of [{ type: 'basic', status: 401, contentType: 'application/json; charset=utf-8' }, { type: 'basic', status: 401, contentType: html }]) {
    assert.deepStrictEqual([net.classify(got).kind, net.classify(got).go], ['login', true], JSON.stringify(got));
  }
  // 터널 쪽이 막음: 다른 주소로 넘겨짐, 또는 403 이 웹 페이지로 옴 → 새로 고침 버튼
  for (const got of [{ type: 'opaqueredirect', status: 0, contentType: null }, { type: 'basic', status: 302, contentType: html }, { type: 'basic', status: 403, contentType: html }]) {
    const failure = net.classify(got);
    assert.equal(failure.kind, 'login', JSON.stringify(got));
    assert.equal(failure.go, undefined);
    const shown = net.message(failure);
    assert.deepStrictEqual([shown.reload, shown.kind], [true, 'error']);
    assert.match(shown.text, /접속 번호를 다시 넣어야 해요/);
    assert.doesNotMatch(shown.text, /node server\.js/);
  }
  // 서버가 꺼짐·닿지 않음: 요청 실패, 20초 넘김, 터널이 주는 502·530 페이지, 이 서버가 주소를 거절한 403(글)
  for (const got of [{ threw: true }, { threw: true, aborted: true }, { type: 'basic', status: 502, contentType: html }, { type: 'basic', status: 530, contentType: html }, { type: 'basic', status: 403, contentType: 'text/plain; charset=utf-8' }, { type: 'basic', status: 200, contentType: html }]) {
    const failure = net.classify(got);
    assert.equal(failure.kind, 'server', JSON.stringify(got));
    const shown = net.message(failure);
    assert.equal(shown.reload, false);
    assert.match(shown.text, /서버에 연결하지 못했습니다.*확인용/);
    assert.doesNotMatch(shown.text, /접속 번호/);
  }
  assert.match(net.message(net.classify({ threw: true, aborted: true })).text, /20초 안에 답이 없음/);
});

test('요금: 화면에는 "부터"를 붙이고, AI에게는 어림값이라고 알려 요금만으로 고르지 않게 한다', () => {
  // 길찾기가 먼 길에도 기본요금만 주는 일이 있다(진짜 응답으로 확인). 직접 계산하지 않고 표시만 바꾼다.
  assert.equal(trip.fareText(1500), '요금 1,500원부터');
  assert.equal(trip.FARE_NOTE, '길찾기 제공 값 · 거리 추가 요금이 빠질 수 있음');
  const [slow, fast] = [parse(busPath('55', 30, { payment: 1650 }))[0], parse(busPath('900', 20, { payment: 1500 }))[0]];
  const found = trip.candidates({ route: slow, setAtMin: 0 }, [slow, fast], 0);
  const sent = JSON.parse(tripAgent.buildPrompt(found.current, found.list));
  assert.match(sent['요금 안내'], /어림값/);
  assert.equal(sent.후보[0].요금, '1,500원'); // 숫자는 받은 값 그대로
  assert.match(tripAgent.SYSTEM_PROMPT, /요금은 길찾기가 준 어림값이다/);
  assert.match(tripAgent.SYSTEM_PROMPT, /요금만으로 고르거나 요금만을 이유로 쓰지 않는다/);
});

// ── 서버 ──

test('서버: 요금, 홈 화면, 휴대폰', async (t) => {
  await new Promise((resolve) => app.server.listen(0, app.HOST, resolve));
  const port = app.server.address().port;
  const local = `${app.HOST}:${port}`;
  const TUNNEL = 'quiet-river-example.trycloudflare.com';
  t.after(() => new Promise((resolve) => app.server.close(resolve)));

  // 주소(Host)를 골라서 부른다. 터널로 들어온 요청은 Host 가 터널 주소다.
  // session: 접속 번호를 통과해 받은 쿠키. 있으면 터널 주소로 부를 때 함께 보낸다. (cookie 를 따로 주면 그것을 보낸다. null 이면 쿠키 없이)
  let session = null;
  const call = (method, url, { host = local, body, cookie, headers = {} } = {}) => new Promise((resolve, reject) => {
    const jar = cookie !== undefined ? cookie : host !== local ? session : null;
    const req = http.request({ host: app.HOST, port, path: url, method, headers: { Host: host, ...(jar ? { Cookie: jar } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 글자나 그림 */ }
        resolve({ status: res.statusCode, type: res.headers['content-type'], setCookie: (res.headers['set-cookie'] || [])[0] || '', buf, text: buf.toString('utf8'), body: json });
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const post = (url, body, host, cookie) => call('POST', url, { host, body: body || {}, cookie });

  let clock = Date.parse('2026-12-23T18:00:00+09:00');
  let aiCalls = [];
  const reset = (outputs = []) => {
    const dir = tmpDir();
    app.resetTrip('replay');
    app.resetTrip('live');
    app.deps.phone = false;
    app.deps.phoneLog = () => {}; // 시험 중에는 확인 줄을 터미널에 적지 않는다
    app.deps.gate = gate.create({ now: () => clock }); // 서버를 새로 켠 것처럼 접속 번호를 새로 만든다
    session = null;
    app.deps.outputDir = dir;
    app.deps.placesFile = path.join(dir, 'places.json');
    app.deps.rulesFile = path.join(dir, 'my-rules.json'); // 실제 규칙 파일을 건드리지 않는다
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
  // 휴대폰에서 열기를 켜고, 접속 번호를 넣어 쿠키를 받는다.
  const phoneOn = async () => {
    app.deps.phone = true;
    const res = await post('/api/login', { code: app.deps.gate.code }, TUNNEL);
    assert.equal(res.status, 200);
    session = res.setCookie.split(';')[0];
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
    assert.equal(first.card.fare, '요금 1,650원부터');
    assert.equal(first.card.fareNote, '길찾기 제공 값 · 거리 추가 요금이 빠질 수 있음');
    assert.equal(fourth.card.fare, '요금 1,650원부터');
    const p = fourth.agent.proposal;
    assert.deepStrictEqual([p.label, p.fare, p.fareDiff], ['버스 900번', '요금 1,900원부터', '250원 비쌈']);
    const sent = JSON.parse(aiCalls[aiCalls.length - 1].prompt);
    assert.equal(sent['지금 가는 길'].요금, '1,650원');
    assert.deepStrictEqual(sent.후보.map((c) => [c.노선, c.요금, c['요금 차이']]), [['버스 900번', '1,900원', '250원 비쌈'], ['버스 12번 → 지하철 가상 2호선 → 버스 3번', '1,650원', '요금 같음']]);
    // 승인하면 카드의 요금도 바뀐 길의 요금이 된다.
    await post('/api/decision', { mode: 'trip-replay', proposalId: fourth.agent.id, decision: 'approved' });
    assert.equal((await state('trip-replay')).card.fare, '요금 1,900원부터');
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
    assert.equal(view.card.fareNote, '');
  });

  await t.test('요금(실시간): 대경선이 낀 길은 카드에 "요금 약 3,250원"과 계산했다는 작은 글이 나온다', async () => {
    const dir = reset();
    const path0 = busPath('7', 95, { payment: 1500 });
    path0.subPath.push({ trafficType: 1, sectionTime: 44, distance: 46400, lane: [{ name: '대경선' }], startName: '대구역', endName: '구미' });
    realSearch(dir, [path0]);
    await goHome();
    const view = (await post('/api/trip/position', at(0))).body;
    assert.deepStrictEqual([view.card.fare, view.card.fareNote], ['요금 약 3,250원', '대경선 요금표 기준으로 계산 · 실제와 다를 수 있음']);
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
    await phoneOn(); // 접속 번호를 통과한 뒤
    assert.equal((await call('GET', '/', { host: TUNNEL })).status, 200);
    assert.equal((await call('GET', '/', { host: TUNNEL.toUpperCase(), cookie: session })).status, 200);
    assert.equal((await call('GET', '/')).status, 200); // 내 컴퓨터 주소는 그대로 된다
    for (const bad of ['example.com', 'trycloudflare.com', `${TUNNEL}.example.com`, `example.com/${TUNNEL}`, `a.b.trycloudflare.com`, `${TUNNEL}:${port}`]) {
      assert.equal((await call('GET', '/', { host: bad, cookie: session })).status, 403, bad);
    }
    app.deps.phone = false;
    assert.equal((await call('GET', '/', { host: TUNNEL })).status, 403);
  });

  await t.test('휴대폰: 화면은 쿠키와 함께 요청하고(manifest 포함), 새로 고침 버튼이 있다', async () => {
    reset();
    const html = (await call('GET', '/')).text;
    // 브라우저는 manifest 를 쿠키 없이 가져온다. use-credentials 가 있어야 로그인 쿠키가 함께 간다.
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials">/);
    // 이 화면이 부르는 파일은 모두 같은 주소의 것이다(밖에서 불러오는 스크립트·스타일·글꼴이 없다). 쿠키를 빼는 crossorigin="anonymous" 도 없다.
    const refs = [...html.matchAll(/<(?:link|script)\b[^>]*?(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length >= 8);
    for (const ref of refs) assert.match(ref, /^\/[^/]/, ref);
    assert.doesNotMatch(html, /crossorigin(?!="use-credentials")/);
    for (const ref of refs) assert.equal((await call('GET', ref)).status, 200, ref);
    assert.match(html, /<button type="button" id="btn-reload"[^>]*hidden>새로 고침<\/button>/);
    // 화면 코드의 요청은 한 군데(request)에서만 나가고, 쿠키를 함께 보내며, 넘겨지는 것을 따라가지 않는다.
    const js = (await call('GET', '/app.js')).text;
    assert.equal(js.match(/\bfetch\(/g).length, 1);
    assert.match(js, /fetch\(url, \{[^}]*credentials: 'same-origin'[^}]*redirect: 'manual'/);
    assert.match(js, /if \(failure\.go\) window\.location\.replace\('\/'\)/); // 401 이면 번호 입력 화면으로
    for (const name of ['/app.js', '/map.js', '/net.js', '/login.js']) assert.doesNotMatch((await call('GET', name)).text, /EventSource|127\.0\.0\.1|localhost/, name);
    // 서비스 워커는 시스템 알림을 띄우는 것 하나(/sw.js)만 app.js 가 붙인다. 그 파일은 요청을 가로채지 않고 파일을 저장하지 않는다(그래서 터널의 요청과 쿠키에 끼어들지 않는다).
    for (const name of ['/map.js', '/net.js', '/login.js']) assert.doesNotMatch((await call('GET', name)).text, /serviceWorker/, name);
    assert.deepStrictEqual([...js.matchAll(/serviceWorker\.register\('([^']+)'\)/g)].map((m) => m[1]), ['/sw.js', '/sw.js']);
    const sw = (await call('GET', '/sw.js')).text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(sw, /'fetch'|caches|importScripts|\/api\//);
    // 이 서버는 쿠키를 만들거나 지우는 머리글을 보내지 않는다.
    const res = await fetch(`http://${local}/api/trip/state?mode=trip-replay`);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('clear-site-data'), null);
  });

  await t.test('휴대폰: 확인 줄은 PHONE=1 일 때만 나오고 manifest 와 아이콘 요청도 찍힌다. 주소, 접속 번호, 쿠키 값, 검색어, 좌표는 적지 않는다', async () => {
    reset();
    const lines = [];
    app.deps.phoneLog = (line) => lines.push(line);
    await call('GET', '/manifest.webmanifest');
    assert.equal(lines.length, 0); // 평소에는 적지 않는다
    await phoneOn();
    lines.length = 0;
    const cookie = `other=1; ${session}`;
    const token = session.split('=')[1];
    const sent = (url, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: app.HOST, port, path: url, method: 'GET', headers: { Host: TUNNEL, ...headers } }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end();
    });
    await sent('/manifest.webmanifest', { Cookie: cookie });
    await sent('/icons/icon-192.png', { Cookie: cookie });
    await sent('/icons/apple-touch-icon.png');
    await sent('/api/trip/state?mode=trip-replay&q=secret-word', { Cookie: 'other=1' });
    await post('/api/trip/position', { mode: 'trip', lat: 10.123456, lng: 20.654321 }, TUNNEL);
    await post('/api/login', { code: 'x' }, TUNNEL);
    await call('GET', '/manifest.webmanifest'); // 맥의 주소
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lines.length, 7);
    assert.match(lines[0], /GET \/manifest\.webmanifest → 200 · 터널 주소 · 접속 번호 통과함/);
    assert.match(lines[1], /GET \/icons\/icon-192\.png → 200 · 터널 주소 · 접속 번호 통과함/);
    assert.match(lines[2], /GET \/icons\/apple-touch-icon\.png → 200 · 터널 주소 · 접속 번호 통과 안 함/);
    assert.match(lines[3], /GET \/api\/trip\/state → 401 · 터널 주소 · 접속 번호 통과 안 함/);
    assert.match(lines[4], /POST \/api\/trip\/position → 200 · 터널 주소 · 접속 번호 통과함/);
    assert.match(lines[5], /POST \/api\/login → 200/); // 이미 통과한 쿠키가 있어서 번호를 보지 않는다
    assert.match(lines[6], /GET \/manifest\.webmanifest → 200 · 컴퓨터 주소 · 접속 번호 필요 없음/);
    const all = lines.join('\n');
    for (const secret of [TUNNEL, 'trycloudflare', app.deps.gate.code, token, 'secret-word', '10.123456', '20.654321', '@']) assert.ok(!all.includes(secret), secret);
    app.deps.phoneLog = () => {};
  });

  await t.test('잠금: 터널 주소는 번호를 통과한 쿠키가 없으면 번호 입력 화면만 주고, /api 는 401 JSON 으로 답한다', async () => {
    reset();
    app.deps.phone = true;
    for (const url of ['/', '/app.js', '/style.css', '/map.js', '/net.js', '/manifest.webmanifest', '/vendor/leaflet/leaflet.js', '/아무거나']) {
      const res = await call('GET', encodeURI(url), { host: TUNNEL });
      assert.deepStrictEqual([res.status, res.type], [401, 'text/html; charset=utf-8'], url);
      assert.match(res.text, /접속 번호 8자리/);
      assert.doesNotMatch(res.text, /어디로 갈까요|app\.js/, url); // 길 안내 화면이 아니다
    }
    // 번호 입력 화면: 숫자 키패드가 뜨는 입력 칸 하나와 버튼 하나. 스크립트와 스타일은 같은 주소의 파일이다.
    const page = (await call('GET', '/', { host: TUNNEL })).text;
    assert.equal(page.match(/<input\b/g).length, 1);
    assert.equal(page.match(/<button\b/g).length, 1);
    assert.match(page, /<input id="code"[^>]*inputmode="numeric"[^>]*maxlength="8"/);
    for (const file of ['/login.css', '/login.js', '/icons/apple-touch-icon.png', '/icons/icon-192.png', '/icons/icon-512.png']) assert.equal((await call('GET', file, { host: TUNNEL })).status, 200, file);
    assert.doesNotMatch((await call('GET', '/login.js', { host: TUNNEL })).text, /innerHTML/);
    // /api 는 무엇이든 401 JSON. 계획도 바뀌지 않는다.
    for (const url of ['/api/trip/state?mode=trip-replay', '/api/state?mode=replay', '/api/아무거나']) {
      const res = await call('GET', encodeURI(url), { host: TUNNEL });
      assert.deepStrictEqual([res.status, res.type, res.body.login], [401, 'application/json; charset=utf-8', true], url);
      assert.equal(res.body.card, undefined);
    }
    for (const [url, body] of [['/api/trip/search', { mode: 'trip-replay', q: '아무거나' }], ['/api/trip/replay/next', { mode: 'trip-replay' }], ['/api/plan/change', { mode: 'trip-replay', proposalId: 'x' }], ['/api/decision', { mode: 'trip-replay', proposalId: 'x', decision: 'approved' }], ['/api/trip/home', { lat: 10, lng: 20 }]]) {
      const res = await post(url, body, TUNNEL);
      assert.deepStrictEqual([res.status, res.body.login], [401, true], url);
    }
    assert.equal(app.state.trip.replay.dest, null); // 검색도 되지 않았다
    // 지어낸 쿠키로는 통과하지 못한다.
    for (const fake of [`${gate.COOKIE}=${'a'.repeat(64)}`, `${gate.COOKIE}=`, `${gate.COOKIE}=${app.deps.gate.code}`, 'other=1']) {
      assert.equal((await call('GET', '/api/trip/state?mode=trip-replay', { host: TUNNEL, cookie: fake })).status, 401, fake);
    }
    // 맥의 주소는 지금처럼 번호 없이 된다.
    assert.equal((await call('GET', '/')).status, 200);
    assert.equal((await call('GET', '/api/trip/state?mode=trip-replay')).status, 200);
    // 맥의 주소인 척해도 터널이 붙이는 머리글이 있으면 번호가 필요하다.
    assert.equal((await call('GET', '/api/trip/state?mode=trip-replay', { headers: { 'Cf-Ray': '1' } })).status, 401);
    assert.equal((await call('GET', '/', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 401);
    // PHONE=1 이 아니면 터널 주소는 전처럼 거절한다(번호 입력 화면도 주지 않는다).
    app.deps.phone = false;
    assert.equal((await call('GET', '/', { host: TUNNEL })).status, 403);
    assert.equal((await post('/api/login', { code: app.deps.gate.code }, TUNNEL)).status, 403);
  });

  await t.test('잠금: 번호를 맞히면 HttpOnly, Secure, SameSite=Lax 쿠키를 받고 그 쿠키로 화면과 /api 가 열린다. 서버를 다시 켜면 못 쓴다', async () => {
    reset();
    app.deps.phone = true;
    const code = app.deps.gate.code;
    assert.match(code, /^\d{8}$/);
    assert.notEqual(gate.create().code + gate.create().code + gate.create().code, code + code + code); // 켤 때마다 새로 만든다
    const wrong = await post('/api/login', { code: code === '12345678' ? '87654321' : '12345678' }, TUNNEL);
    assert.deepStrictEqual([wrong.status, wrong.body.ok, wrong.setCookie], [401, false, '']);
    assert.match(wrong.body.text, /번호가 맞지 않습니다\. 4번 더 틀리면 10분 동안 잠깁니다/);
    const ok = await post('/api/login', { code }, TUNNEL);
    assert.deepStrictEqual([ok.status, ok.body], [200, { ok: true }]);
    const parts = ok.setCookie.split('; ');
    assert.ok(parts.includes('HttpOnly') && parts.includes('Secure') && parts.includes('SameSite=Lax') && parts.includes('Path=/'), ok.setCookie);
    const [name, value] = parts[0].split('=');
    assert.equal(name, gate.COOKIE);
    assert.match(value, /^[0-9a-f]{64}$/); // 접속 번호가 아닌 무작위 값
    assert.ok(!ok.setCookie.includes(code) && !ok.text.includes(code));
    const cookie = parts[0];
    assert.equal((await call('GET', '/', { host: TUNNEL, cookie })).status, 200);
    assert.match((await call('GET', '/', { host: TUNNEL, cookie })).text, /어디로 갈까요/);
    assert.equal((await call('GET', '/manifest.webmanifest', { host: TUNNEL, cookie })).status, 200);
    assert.equal((await call('GET', '/api/trip/state?mode=trip-replay', { host: TUNNEL, cookie: `other=1; ${cookie}` })).status, 200);
    // 한 번 더 맞히면 다른 값의 쿠키를 받고, 둘 다 쓸 수 있다(휴대폰 브라우저와 홈 화면 앱).
    const second = (await post('/api/login', { code }, TUNNEL, null)).setCookie.split(';')[0];
    assert.notEqual(second, cookie);
    assert.equal((await call('GET', '/api/trip/state?mode=trip-replay', { host: TUNNEL, cookie: second })).status, 200);
    // 시간이 지나도 서버가 켜져 있는 동안은 유지된다.
    clock += 12 * 3600 * 1000;
    assert.equal((await call('GET', '/api/trip/state?mode=trip-replay', { host: TUNNEL, cookie })).status, 200);
    // 서버를 다시 켜면(새 번호) 예전 쿠키와 예전 번호는 못 쓴다.
    app.deps.gate = gate.create({ now: () => clock });
    assert.equal((await call('GET', '/api/trip/state?mode=trip-replay', { host: TUNNEL, cookie })).status, 401);
    if (app.deps.gate.code !== code) assert.equal((await post('/api/login', { code }, TUNNEL)).status, 401);
    // 번호는 기록 폴더에 없다.
    const dir = app.deps.outputDir;
    const written = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    assert.ok(!written.includes(code));
  });

  await t.test('잠금: 번호를 5번 틀리면 10분 동안 맞는 번호도 거절한다. 10분이 지나면 다시 된다', async () => {
    reset();
    app.deps.phone = true;
    const code = app.deps.gate.code;
    const bad = code === '00000000' ? '11111111' : '00000000';
    const lefts = [];
    for (let i = 0; i < 4; i++) {
      const res = await post('/api/login', { code: bad }, TUNNEL);
      assert.equal(res.status, 401);
      lefts.push(Number(res.body.text.match(/(\d)번 더 틀리면/)[1]));
    }
    assert.deepStrictEqual(lefts, [4, 3, 2, 1]);
    const fifth = await post('/api/login', { code: bad }, TUNNEL);
    assert.equal(fifth.status, 429);
    assert.match(fifth.body.text, /10분 뒤에 다시 해 주세요/);
    const locked = await post('/api/login', { code }, TUNNEL); // 맞는 번호도 거절
    assert.deepStrictEqual([locked.status, locked.setCookie], [429, '']);
    clock += 9 * 60000;
    assert.match((await post('/api/login', { code }, TUNNEL)).body.text, /1분 뒤에/);
    clock += 61000;
    assert.equal((await post('/api/login', { code }, TUNNEL)).status, 200);
    // 이상한 입력도 틀린 것으로 센다. 서버가 넘어지지 않는다.
    reset();
    app.deps.phone = true;
    for (const odd of [null, 12345678, ['1'], { a: 1 }, '', 'x'.repeat(500)]) assert.ok([401, 429].includes((await post('/api/login', { code: odd }, TUNNEL)).status));
    assert.equal((await post('/api/login', { code: app.deps.gate.code }, TUNNEL)).status, 429); // 5번 넘게 틀려서 잠김
    // 맞힌 뒤에는 틀린 횟수를 처음부터 센다.
    reset();
    app.deps.phone = true;
    for (let i = 0; i < 4; i++) await post('/api/login', { code: bad }, TUNNEL);
    assert.equal((await post('/api/login', { code: ` ${app.deps.gate.code} ` }, TUNNEL)).status, 200);
    for (let i = 0; i < 4; i++) assert.equal((await post('/api/login', { code: bad }, TUNNEL)).status, 401);
  });

  await t.test('휴대폰: 터널로 들어온 요청도 승인 없이는 계획을 바꾸지 못하고, 승인하면 바뀐다. 승인 기록이 남는다', async () => {
    const dir = reset([PICK_A]);
    await phoneOn();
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
    await phoneOn();
    const again = (await toFourth(TUNNEL)).fourth;
    await post('/api/decision', { mode: 'trip-replay', proposalId: again.agent.id, decision: 'rejected' }, TUNNEL);
    assert.equal((await post('/api/plan/change', { mode: 'trip-replay', proposalId: again.agent.id }, TUNNEL)).status, 403);
    assert.equal((await state('trip-replay', TUNNEL)).card.headline, again.card.headline);
  });

  await t.test('휴대폰: 터널과 컴퓨터가 하루 25번과 3분 쉬기를 함께 쓴다 (횟수는 서버가 한 군데에서 센다)', async () => {
    const dir = reset();
    await phoneOn();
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
