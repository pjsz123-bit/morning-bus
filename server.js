'use strict';
// 화면을 보여 주는 서버. 내 컴퓨터(127.0.0.1)에서만 열린다.
// 실행: node server.js  →  브라우저에서 http://127.0.0.1:3000

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const gateLib = require('./lib/gate');
const plan = require('./lib/plan');
const live = require('./lib/live');
const agent = require('./lib/agent');
const ai = require('./lib/ai');
const approval = require('./lib/approval');
const trip = require('./lib/trip');
const tripAgent = require('./lib/trip-agent');
const criteria = require('./lib/criteria');
const criteriaAgent = require('./lib/criteria-agent');
const rules = require('./lib/rules');
const ruleAgent = require('./lib/rule-agent');
const places = require('./lib/places');
const odsay = require('./lib/odsay');
const timetable = require('./lib/timetable');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROUTE_FILE = path.join(__dirname, 'data', 'private', 'my-route.json');
const FOUND_FILE = path.join(__dirname, 'data', 'private', 'found.json');
const REPLAY_FILE = path.join(__dirname, 'data', 'replay.json');
const REPLAY_TRIP_FILE = path.join(__dirname, 'data', 'replay-trip.json');

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/map.js': ['map.js', 'text/javascript; charset=utf-8'],
  '/net.js': ['net.js', 'text/javascript; charset=utf-8'],
  // 시스템 알림을 띄우는 데만 쓰는 아주 작은 서비스 워커. 파일을 저장(캐시)하지 않고 요청을 가로채지 않는다.
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  // 지도 라이브러리 Leaflet 1.9.4 (public/vendor/leaflet/ 에 파일로 둔다. 밖에서 불러오지 않는다)
  '/vendor/leaflet/leaflet.js': ['vendor/leaflet/leaflet.js', 'text/javascript; charset=utf-8'],
  '/vendor/leaflet/leaflet.css': ['vendor/leaflet/leaflet.css', 'text/css; charset=utf-8'],
  // 휴대폰의 "홈 화면에 추가"에 쓰는 설정 파일과 아이콘 (아이콘은 public/icons/icon.svg 로 직접 그린 것)
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  ...Object.fromEntries(['icon-192.png', 'icon-512.png', 'apple-touch-icon.png'].map((name) => [`/icons/${name}`, [`icons/${name}`, 'image/png']])),
  ...Object.fromEntries(['layers.png', 'layers-2x.png', 'marker-icon.png', 'marker-icon-2x.png', 'marker-shadow.png'].map((name) => [`/vendor/leaflet/images/${name}`, [`vendor/leaflet/images/${name}`, 'image/png']])),
};
const TILE_ORIGIN = 'https://tile.openstreetmap.org'; // 실시간 모드의 배경 지도. 화면이 받는 바깥 자료는 이것 하나뿐이다 (data: 는 Leaflet 이 타일을 치울 때 쓰는 빈 그림)

const REFRESH_MS = 30000; // 실시간은 30초마다
const SAME_BUS_SHIFT_MIN = 10; // 실시간에서 도착 시각이 이보다 많이 달라지면 다른 버스로 본다
const WALK_CHOICES = [3, 5, 8, 10, 15];
const WALK_QUESTIONS = {
  walkToStopMin: '집에서 정류장까지 걸어서 몇 분 걸리나요?',
  walkToClassMin: '내리는 정류장에서 강의실까지 걸어서 몇 분 걸리나요?',
};

// 재생 자료. expected(정답)는 시험에서만 쓰므로 여기서는 꺼내지 않는다.
const replayFile = JSON.parse(fs.readFileSync(REPLAY_FILE, 'utf8'));
const replay = { settings: replayFile.settings, routes: replayFile.routes, frames: replayFile.frames };
const replayTrip = JSON.parse(fs.readFileSync(REPLAY_TRIP_FILE, 'utf8')); // 목적지까지 가는 길의 가상 자료

const state = {
  replayIndex: 0,
  replayPlan: null,
  livePlan: null,
  liveFetch: null, // { at, result }
  // 모드마다 Agent 실행은 하나만 기억한다. (replay, live: 학교 / trip: 길 실시간, trip-replay: 길 재생)
  agent: { replay: null, live: null, trip: null, 'trip-replay': null },
  liveAgentHistory: [], // 실시간 등교 모드에서 Agent가 돈 버스와 시각 [{ routeNo, busAtMin, atMs }]
  liveAgentHold: null, // Agent를 다시 돌리지 않은 이유 ('same' | 'cooldown')
  trip: { live: newTripState(), replay: newTripState() },
  replayRules: rules.memoryStore(), // 재생 모드의 "내 규칙"은 메모리에만 둔다. 실제 규칙 파일은 건드리지 않는다
  noticeSeq: 0, // 알림 번호 (같은 일은 한 번만 알리려고 붙인다)
};

// 목적지까지 가는 길의 상태. 위치와 검색 결과는 여기(메모리)에만 두고 기록에 남기지 않는다.
function newTripState() {
  return {
    dest: null, // 목적지 { name, lat, lng }
    origin: null, // 직접 고른 출발 위치 { name, lat, lng }. 없으면 브라우저 위치를 쓴다
    results: null, // 방금 검색한 결과 { target: 'dest' | 'origin', list }
    searchMessage: null,
    searchNote: null, // 검색 결과 아래에 적을 안내
    here: null, // 브라우저가 마지막으로 알려 준 위치 { lat, lng, atMs }. 목적지를 바꿔도 다시 기다리지 않고 쓴다 (메모리에만 둔다)
    waitUntil: 0, // 길찾기 사이에 쉬는 중이면 다시 찾을 수 있는 시각
    inter: null, // 저장해 둔 기차·고속버스 구간 { routes, reaches, droppedFar, droppedMixed, at }
    foundAtMin: null, // 길을 찾은 시각 (한국 시간, 그날의 분)
    index: 0, // 재생에서 몇 번째 상황인지
    plan: null, // 지금 계획 { route, setAtMin }
    shown: null, // 화면에 보여 줄 남은 시간과 길 { minutes, route }
    lastPoint: null, // 지난번에 길을 찾은 곳
    searches: 0,
    skippedM: null, // 충분히 움직이지 않아 다시 찾지 않았을 때 움직인 거리
    skippedAccM: null, // 위치 오차보다 작게 움직여서 다시 찾지 않았을 때의 오차(m)
    waitText: null, // 방금 길찾기를 불러서 쉬는 중일 때의 안내
    nightDropped: 0, // 심야 시간이 아니라서 뺀 심야버스 길의 수
    routes: null, // 마지막으로 찾은 길들. 기준이나 약속 시각을 바꾸면 새로 부르지 않고 이것으로 다시 따진다 (메모리에만 둔다)
    foundNowMin: null, // 길을 찾은 시각 (nowMin 과 같은 눈금)
    filtered: 0, // 더 빠르지만 기준에 맞지 않아 권하지 않은 길의 수
    base: criteria.DEFAULT, // 지금 기준: 사람이 고른 길의 종류 (가장 빠른 길이면 fast). 목적지나 출발 위치를 바꾸면 처음으로 돌아간다
    today: null, // 오늘만 쓰는 기준 { criterion, walkMaxM, transferMax, day }. 사람이 승인한 뒤에만 생긴다
    criteriaRun: null, // 오늘 사정을 기준으로 바꾸는 Agent 실행
    deadline: null, // 약속 시각 { at(nowMin 과 같은 눈금), choice, clockMin }
    ruled: 0, // 내 규칙 때문에 후보에서 뺀 길의 수
    ruleRun: null, // 거절이 쌓여 규칙을 만들자고 묻는 Agent 실행
    quietUntil: 0, // "30분 동안 조용히": 이 시각까지는 먼저 알리지 않는다
    seen: { deadline: null, deadlineNotice: null, ended: false, endedNotice: null }, // 먼저 알릴 일이 "새로 생겼는지" 보려고 지난 상태를 기억한다
    lastRideBy: null, // 막차를 시간표로 확인했으면 그날의 요일 이름 ("평일")
    train: null, // [기차도 비교하기]로 만든 기차 길 { routes, at(nowMin 과 같은 눈금), from }
    trainMessage: null, // 기차를 찾다가 난 오류 문구
    destTrain: undefined, // 목적지가 기차역이면 그 역 { id, arrivals }. 아직 찾아보지 않았으면 undefined, 기차역이 아니면 null
    message: null,
    retryAt: 0, // 오류 뒤에 이 시각까지는 다시 부르지 않는다
    source: null,
    usage: null,
    busy: null,
  };
}

// 시험에서 가짜 AI, 가짜 길찾기, 임시 폴더, 가짜 시계로 바꿔 끼우는 곳.
const deps = {
  askAi: ai.ask,
  outputDir: path.join(__dirname, 'output'),
  agentTimeoutMs: agent.TIMEOUT_MS,
  searchRoutes: odsay.searchRoutes,
  searchStations: odsay.searchStations,
  searchTrainStations: odsay.searchTrainStations,
  // 시간표(막차, 기차). 서버를 직접 켰을 때만 진짜를 쓴다. 시험에서 이 파일을 불러올 때는 꺼 두고, 필요한 시험이 가짜를 끼운다(진짜 호출과 내 파일 읽기를 막으려고).
  fetchTimetable: require.main === module ? odsay.fetchTimetable : null,
  savedTimetables: require.main === module ? odsay.savedTimetables : null,
  savedTrainStation: require.main === module ? odsay.savedTrainStation : null,
  placesFile: places.FILE,
  rulesFile: rules.FILE, // 실시간의 "내 규칙" (data/private/)
  homeFile: places.LEGACY_HOME_FILE, // 예전에 저장한 집 위치 (places.json 이 없을 때만 읽는다)
  now: () => Date.now(),
  // 휴대폰에서 열기: PHONE=1 로 켰을 때만 Cloudflare quick tunnel 주소로 온 요청을 받는다. 평소에는 내 컴퓨터 주소만 받는다.
  phone: process.env.PHONE === '1',
  // 터널로 온 요청을 잠그는 접속 번호. 서버를 켤 때마다 새로 만들고 메모리에만 둔다.
  gate: gateLib.create({ now: () => deps.now() }),
  phoneLog: (line) => console.log(line),
};

// quick tunnel 의 주소는 켤 때마다 바뀌는 "이름.trycloudflare.com" 이다. 터널로 온 요청은 접속 번호를 통과한 쿠키가 있어야 한다(lib/gate.js).
const TUNNEL_HOST = /^[a-z0-9-]+\.trycloudflare\.com$/;
function allowedHost(host, port) {
  if (host === `${HOST}:${port}` || host === `localhost:${port}`) return true;
  return deps.phone === true && TUNNEL_HOST.test(host);
}
// 터널을 거쳐 온 요청인지. 주소가 내 컴퓨터여도 터널 프로그램이 붙이는 머리글이 있으면 터널로 온 것으로 본다(주소를 꾸며 잠금을 피하지 못하게).
const TUNNEL_HEADERS = ['cf-ray', 'cf-connecting-ip', 'cdn-loop', 'x-forwarded-for'];
function viaTunnel(req, host, port) {
  if (deps.phone !== true) return false; // 평소에는 터널 주소를 아예 받지 않는다
  const local = host === `${HOST}:${port}` || host === `localhost:${port}`;
  return !local || TUNNEL_HEADERS.some((h) => req.headers[h] !== undefined);
}
// 번호 없이 받을 수 있는 것: 번호 입력 화면의 파일과 홈 화면 아이콘(휴대폰이 쿠키 없이 내려받을 수 있다. 개인정보가 없다).
const OPEN_FILES = {
  '/login.css': ['login.css', 'text/css; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  ...Object.fromEntries(['icon-192.png', 'icon-512.png', 'apple-touch-icon.png'].map((name) => [`/icons/${name}`, [`icons/${name}`, 'image/png']])),
};
const LOGIN_PAGE = ['login.html', 'text/html; charset=utf-8'];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 한국 시간으로 지금이 자정부터 몇 분인지
function nowMinKst() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return get('hour') * 60 + get('minute');
}

// 화면에 보낼 모양으로 바꾼다.
function present(view) {
  return {
    headline: view.headline,
    warning: view.warning,
    options: view.options.map((o) => ({
      routeNo: o.routeNo,
      busAt: plan.clock(o.busAtMin),
      leaveAt: plan.clock(o.leaveAtMin),
      latestLeaveAt: o.status === plan.STATUS.TIGHT ? plan.clock(o.latestLeaveAtMin) : null,
      classAt: plan.clock(o.classAtMin),
      status: o.status,
      planned: o === view.current,
    })),
  };
}

// ── Agent와 승인 ──

// 정한 버스가 "불가"이면 Agent를 시작한다. 같은 상황에서는 몇 번을 불러도 한 번만 돈다.
function syncAgent(mode, situation, view, snapshot) {
  const current = view.current;
  const old = state.agent[mode];
  if (mode === 'live') state.liveAgentHold = null;
  if (current && current.status === plan.STATUS.NO) {
    const key = `${situation}:${current.routeNo}`;
    if (mode !== 'live') {
      if (!old || old.key !== key) startAgent(mode, key, current, snapshot);
    } else {
      // 실시간: 같은 버스에는 한 번만, 한 번 돈 뒤 5분 안에는 다시 돌지 않는다.
      const bus = { routeNo: current.routeNo, busAtMin: current.busAtMin };
      const nowMs = deps.now();
      state.liveAgentHistory = state.liveAgentHistory.filter((h) => nowMs - h.atMs < 3 * 60 * 60 * 1000);
      const check = agent.shouldStart(state.liveAgentHistory, bus, nowMs);
      if (check.seen) check.seen.busAtMin = bus.busAtMin; // 같은 버스가 조금씩 더 늦어져도 같은 버스로 본다
      if (check.ok) {
        startAgent(mode, key, current, snapshot);
        state.liveAgentHistory.push({ ...bus, atMs: nowMs, runId: state.agent[mode].id });
      } else if (!(old && check.seen && check.seen.runId === old.id)) {
        // 이 버스로 돈 결과가 화면에 남아 있으면 그대로 두고, 아니면 다시 돌리지 않는 이유만 알린다.
        state.agent[mode] = null;
        state.liveAgentHold = check.why;
      }
    }
  } else if (old && !(old.decision === 'approved' && current && current.routeNo === old.proposal.routeNo)) {
    state.agent[mode] = null; // 상황이 끝났다. (승인해서 바꾼 버스를 타는 동안에는 결과를 계속 보여 준다)
  }
  return state.agent[mode];
}

function startAgent(mode, key, current, snapshot) {
  const run = {
    id: crypto.randomUUID(), key, mode, status: 'running', steps: [], proposal: null, failure: null, decision: null, totalMs: null,
    from: { routeNo: current.routeNo, busAtMin: current.busAtMin },
    to: null, // 제안이 나오면 채운다
    apply: (next) => {
      if (mode === 'replay') state.replayPlan = next;
      else state.livePlan = next;
    },
  };
  state.agent[mode] = run;
  agent.run({ snapshot, planned: current, mode }, {
    askAi: deps.askAi,
    logFile: path.join(deps.outputDir, 'agent.jsonl'),
    timeoutMs: deps.agentTimeoutMs,
    runId: run.id,
    onStep: (step) => run.steps.push({ tool: step.tool, reason: step.reason }),
  }).then((result) => {
    run.proposal = result.proposal;
    run.failure = result.failure;
    run.totalMs = result.totalMs;
    if (result.proposal) run.to = { routeNo: result.proposal.routeNo, busAtMin: result.proposal.busAtMin };
  }, () => {
    run.failure = 'Agent를 실행하지 못했습니다';
  }).finally(() => {
    run.status = 'done';
  });
}

function presentAgent(run) {
  const p = run.proposal;
  const o = p && p.option;
  return {
    id: run.id,
    status: run.status,
    steps: run.steps,
    failure: run.failure,
    decision: run.decision,
    seconds: run.totalMs === null ? null : Math.round(run.totalMs / 100) / 10,
    proposal: p && {
      byAi: p.byAi,
      routeNo: p.routeNo,
      busAt: plan.clock(o.busAtMin),
      leaveAt: plan.clock(o.leaveAtMin),
      latestLeaveAt: o.status === plan.STATUS.TIGHT ? plan.clock(o.latestLeaveAtMin) : null,
      classAt: plan.clock(o.classAtMin),
      status: o.status,
      reason: p.reason,
      rejected: p.rejected,
    },
  };
}

const approvalLog = () => ({ logFile: path.join(deps.outputDir, 'approvals.jsonl') });
const modeOf = (body) => (body && Object.hasOwn(state.agent, String(body.mode)) ? body.mode : 'replay');

// 제안이 끝난 실행을 찾는다. 번호가 다르거나 아직 도는 중이면 null. (길·버스 제안과, 오늘 사정으로 기준을 바꾸자는 제안)
function findRun(body) {
  const mode = modeOf(body);
  const tripKind = mode === 'trip' ? 'live' : mode === 'trip-replay' ? 'replay' : null;
  const runs = [state.agent[mode], tripKind ? state.trip[tripKind].criteriaRun : null, tripKind ? state.trip[tripKind].ruleRun : null];
  return runs.find((run) => run && run.status === 'done' && run.proposal && body && run.id === body.proposalId) || null;
}

// 계획을 바꾸는 유일한 곳. 승인 기록이 없으면 approval.changePlan 이 오류로 멈춘다.
function changePlan(body) {
  const run = findRun(body);
  const request = run
    ? { proposalId: run.id, mode: run.mode, from: run.from, to: run.to }
    : { proposalId: body && body.proposalId, mode: modeOf(body) };
  if (!run) {
    // 지금 살아 있는 제안이 아니다. 승인 기록이 없으면 여기서 거절(403)되고, 있어도 바꿀 대상이 없다.
    const found = typeof request.proposalId === 'string' ? approval.decisionFor(request.proposalId, approvalLog()) : null;
    if (!found || found.decision !== 'approved') approval.changePlan(request, approvalLog());
    const error = new Error('지금 바꿀 수 있는 제안이 아닙니다.');
    error.code = 'NO_PROPOSAL';
    throw error;
  }
  const next = approval.changePlan(request, approvalLog()); // 승인 확인이 먼저다
  run.apply(next);
}

// 사람의 승인/거절을 기록하고, 승인이면 계획을 바꾼다.
function decide(body) {
  const run = findRun(body);
  if (!run) return { status: 404, body: { ok: false, text: '지금 결정할 수 있는 제안이 아닙니다.' } };
  try {
    approval.record({ proposalId: run.id, decision: body.decision, mode: run.mode, from: run.from, to: run.to }, approvalLog());
  } catch (err) {
    if (err.code === 'ALREADY_DECIDED') return { status: 409, body: { ok: false, text: err.message } };
    if (err.code === 'BAD_REQUEST') return { status: 400, body: { ok: false, text: err.message } };
    throw err;
  }
  run.decision = body.decision;
  if (body.decision === 'approved') changePlan(body);
  else if (run.onReject) run.onReject();
  return { status: 200, body: { ok: true } };
}

// ── 목적지까지 가는 길 ──

const tripMode = (kind) => (kind === 'live' ? 'trip' : 'trip-replay');
const kstDay = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10); // 한국 시간의 날짜

// 지금 쓰는 기준. 승인한 "오늘 기준"이 있으면 그것(실시간은 한국 시간 자정까지), 없으면 버튼으로 고른 내 기준.
function activeCriteria(kind) {
  const st = state.trip[kind];
  if (st.today && kind === 'live' && st.today.day !== kstDay(deps.now())) st.today = null; // 날이 바뀌면 끝난다
  return st.today || { criterion: st.base, walkMaxM: null, transferMax: null };
}

// 찾아 둔 길(st.routes)을 지금 기준과 약속 시각으로 따진다. 길찾기를 새로 부르지 않는다.
//   처음이면 기준에 가장 맞는 길을 계획으로 삼는다. 계획이 있으면 계획은 그대로 두고, 기준에 맞는 후보가 있을 때만 Agent를 시작한다.
const rulesStore = (kind) => (kind === 'live' ? rules.fileStore(deps.rulesFile) : state.replayRules);

// 먼저 알릴 일이 새로 생겼는지 본다: 약속 시각이 빠듯함·늦음으로 바뀜, 막차 경고가 생김. (새 제안은 tripNotices 가 Agent 실행을 보고 안다)
//   silent: 내가 방금 약속 시각을 직접 정한 경우. 화면에서 바로 보이므로 알리지 않고 상태만 기억한다.
function noteChanges(kind, silent = false) {
  const st = state.trip[kind];
  if (!st.shown) return;
  const spare = st.deadline ? criteria.margin(st.deadline.at, st.foundNowMin + st.shown.minutes) : null;
  const status = spare && spare.status !== 'ok' ? spare.status : null;
  if (status !== st.seen.deadline) st.seen.deadlineNotice = status && !silent ? { id: `deadline:${++state.noticeSeq}`, status } : null;
  st.seen.deadline = status;
  const ended = Boolean(st.shown.route.ended);
  if (ended !== st.seen.ended) st.seen.endedNotice = ended ? { id: `lastride:${++state.noticeSeq}` } : null;
  st.seen.ended = ended;
}

// 지금 먼저 알릴 일들. 글에는 위치, 역, 정류장, 노선 이름을 넣지 않는다. 알림에서는 승인할 수 없고, 화면으로 와서 승인한다.
const QUIET_MIN = 30;
const NOTICE_TEXT = {
  faster: '더 빠른 길을 찾았어요. 확인해 주세요.',
  better: '내 기준에 더 맞는 길을 찾았어요. 확인해 주세요.',
  tight: '약속 시각이 빠듯해졌어요. 확인해 주세요.',
  late: '약속 시각에 늦을 것 같아요. 확인해 주세요.',
  lastride: '막차가 끊겼을 수 있어요. 운행 시간을 확인해 주세요.',
};
function tripNotices(kind) {
  const st = state.trip[kind];
  if (deps.now() < st.quietUntil || !st.shown) return [];
  const list = [];
  const run = state.agent[tripMode(kind)];
  if (run && run.kind === 'trip' && run.status === 'done' && run.proposal && !run.decision) {
    list.push({ id: `proposal:${run.id}`, kind: 'proposal', text: run.proposal.candidate.gainMin > 0 ? NOTICE_TEXT.faster : NOTICE_TEXT.better });
  }
  if (st.seen.deadlineNotice) list.push({ id: st.seen.deadlineNotice.id, kind: 'deadline', text: NOTICE_TEXT[st.seen.deadlineNotice.status] });
  if (st.seen.endedNotice) list.push({ id: st.seen.endedNotice.id, kind: 'lastride', text: NOTICE_TEXT.lastride });
  return list;
}

function tripEvaluate(kind, { silent = false } = {}) {
  evaluateRoutes(kind);
  noteChanges(kind, silent);
}

function evaluateRoutes(kind) {
  const st = state.trip[kind];
  const mode = tripMode(kind);
  st.filtered = 0;
  st.ruled = 0;
  if (!st.routes || st.routes.length === 0) return;
  const c = activeCriteria(kind);
  const nowMin = st.foundNowMin;
  const deadlineAt = st.deadline ? st.deadline.at : null;
  if (!st.plan) {
    const best = criteria.order(st.routes, c, { departAt: nowMin, deadlineAt })[0];
    st.plan = { route: best, setAtMin: nowMin };
    st.shown = { minutes: best.totalMin, route: best };
    state.agent[mode] = null;
    return;
  }
  const found = criteria.candidates(st.plan, st.routes, nowMin, c, { deadlineAt, rules: rules.active(rulesStore(kind)) }); // 지금 기준과 내 규칙을 함께 적용한다
  st.ruled = found.ruled;
  st.shown = { minutes: found.current.minutes, route: found.current.route };
  st.filtered = found.filtered;
  st.filteredWhy = found.filteredWhy;
  st.filteredBeside = found.list.length > 0; // 뺀 길 말고 제안할 후보가 따로 있는가
  if (found.list.length === 0) state.agent[mode] = null; // 기준에 맞는 후보가 없으면 Agent는 시작하지 않는다
  else startTripAgent(kind, found, nowMin, c);
}
const GAP_MIN = Math.round(odsay.MIN_GAP_MS / 60000); // 길찾기 사이에 쉬는 시간(분). 화면 글에 쓴다
// 브라우저가 알려 준 위치 오차(m). 숫자가 아니거나 0 이하면 모르는 것(0)으로 둔다.
const accuracyOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 100000) : 0);
const placeOpts = () => ({ file: deps.placesFile, legacyHomeFile: deps.homeFile });
const kstMinOfDay = (ms) => Math.floor((ms + 9 * 3600 * 1000) / 60000) % 1440;
const KIND_BADGES = { bus: '정류장', subway: '지하철역', train: '기차역', expressbus: '고속버스', intercitybus: '시외버스', air: '공항' }; // 검색 결과의 짧은 배지
const KIND_LABELS = { bus: '버스 정류장', subway: '지하철역', train: '기차역', expressbus: '고속버스터미널', intercitybus: '시외버스터미널', air: '공항' };

// 실시간: 지금 위치(point)에서 목적지까지의 길을 찾는다.
//   시내면 한 번 부른다. 다른 도시면 "기차·고속버스 구간"과 "출발역까지 가는 길"을 따로 불러 합친다.
//   기차 구간은 st.inter 에 저장해 두고, 5km 넘게 움직이기 전에는 출발역까지의 길만 다시 부른다.
async function tripSearch(st, point) {
  const dest = st.dest;
  let inter = st.inter && !trip.intercityStale(st.inter.at, point) ? st.inter : null;
  let found = null;
  if (!inter) {
    found = await deps.searchRoutes({ from: point, to: { lat: dest.lat, lng: dest.lng } });
    if (!found.routes.some((r) => r.intercity)) {
      st.inter = null;
      return found;
    }
    const pick = trip.pickIntercity(found.routes, dest);
    if (pick.routes.length === 0) throw new odsay.OdsayError('none', '여기서 목적지까지 가는 대중교통 길을 찾지 못했습니다.');
    // 출발역 하나를 고르고, 그 역에서 떠나는 길만 쓴다. (출발역마다 가는 길을 따로 부르면 한도를 너무 많이 쓴다)
    inter = { ...pick, routes: trip.fromNearestStation(pick.routes, point), at: point };
    st.inter = inter; // 아래 호출이 실패해도 기차 구간은 저장해 둔다
  }
  const station = inter.routes[0].startPoint;
  let heads = [null]; // 이미 출발역에 있으면 가는 길이 필요 없다
  let last = found;
  if (live.meters(point, station) > trip.REACH_M) {
    // 방금 기차 구간을 불렀으면 이어서 부르는 것이므로 3분 쉬기를 따지지 않는다.
    last = await deps.searchRoutes({ from: point, to: station }, found && found.source === 'api' ? { gap: false } : {});
    heads = last.routes.filter((r) => !r.intercity);
    if (heads.length === 0) throw new odsay.OdsayError('none', '출발역까지 가는 대중교통 길을 찾지 못했습니다.');
  }
  const routes = [
    ...heads.map((h) => trip.combine(h, inter.routes[0])),
    ...inter.routes.slice(1).map((r) => trip.combine(heads[0], r)),
  ].sort((a, b) => a.totalMin - b.totalMin);
  return { routes, source: last ? last.source : 'cache', usage: last ? last.usage : null };
}

// 새 위치(point)가 왔을 때 할 일. 실시간과 재생이 같은 코드를 쓴다.
//   50m 넘게(위치 오차 accuracyM 보다 크게) 움직였을 때만 search()로 길을 다시 찾고, 지금 계획보다 3분 이상 빠른 후보가 있으면 Agent를 시작한다.
//   nowMin: 지금 시각(분). 실시간은 1970년부터 센 분, 재생은 그날의 분.  clockMin: 화면에 적을 한국 시간(그날의 분)
async function tripAdvance(kind, point, nowMin, clockMin, search, accuracyM = 0) {
  const st = state.trip[kind];
  const mode = tripMode(kind);
  st.skippedM = null;
  st.skippedAccM = null;
  st.waitText = null;
  st.waitUntil = 0;
  if (!trip.movedEnough(st.lastPoint, point, trip.MOVE_M, accuracyM)) {
    st.skippedM = Math.round(trip.movedMeters(st.lastPoint, point));
    if (st.skippedM > trip.MOVE_M) st.skippedAccM = Math.round(accuracyM); // 거리는 넘었지만 위치 오차보다 작다
    return;
  }
  if (deps.now() < st.retryAt) return; // 오류가 난 뒤에는 한도를 아끼려고 잠시 쉰다

  let found;
  try {
    found = await search();
  } catch (err) {
    const kindOf = err instanceof odsay.OdsayError ? err.kind : 'unknown';
    let text = err instanceof odsay.OdsayError ? err.message : '길을 찾는 중에 문제가 생겼습니다.';
    if (kindOf === 'wait') {
      // 오류가 아니다. 진짜 호출 사이에 3분을 쉬는 중이라 보던 계획을 그대로 둔다.
      // 보던 계획이 없으면(목적지를 막 바꾼 경우) 화면이 남은 시간을 알려 준다.
      st.waitText = text;
      st.waitUntil = deps.now() + (Number.isFinite(err.waitSec) ? err.waitSec : odsay.MIN_GAP_MS / 1000) * 1000;
      return;
    }
    if (kindOf === 'near') {
      // 오류가 아니라 목적지 근처에 온 것이다.
      Object.assign(st, { plan: null, shown: null, lastPoint: point, message: { kind: 'empty', text } });
      state.agent[mode] = null;
      return;
    }
    if (kindOf === 'none') st.lastPoint = point; // 더 움직인 뒤에 다시 찾는다
    else if (kindOf === 'auth' || kindOf === 'nokey') {
      st.retryAt = Infinity;
      text += ' 고친 뒤 서버를 다시 켜 주세요.';
    } else if (kindOf !== 'limit') {
      st.retryAt = deps.now() + 5 * 60 * 1000;
      text += ' 5분 뒤에 다시 찾습니다.';
    }
    st.message = { kind: 'error', text };
    return;
  }

  // 심야 시간(밤 11시~새벽 4시)이 아니면 심야버스가 든 길을 뺀다.
  const night = trip.withoutNightBuses(found.routes, Math.floor(clockMin / 60));
  // 타는 시각이 밤늦은 구간에 "막차가 끊겼을 수 있음"을 붙이고, 그런 길은 뒤로 보낸다. (판단은 코드가 한다)
  // 밤늦게 타는 구간은 받아 둔 시간표(없으면 하루 8번까지 새로 받음)로 확실하게 판단한다. 시간표가 없는 구간은 어림 그대로다.
  const tables = kind === 'live' ? await lastRideTables(st, night.routes, clockMin) : null;
  found = { ...found, routes: withTrain(st, trip.markLastRides(night.routes, clockMin, undefined, tables ? tables.find : null), nowMin) };
  Object.assign(st, { message: null, lastPoint: point, searches: st.searches + 1, source: found.source, usage: (tables && tables.usage) || found.usage || st.usage, nightDropped: night.dropped, foundAtMin: clockMin, lastRideBy: tables ? tables.day : null });
  st.routes = found.routes;
  st.foundNowMin = nowMin;
  if (found.routes.length === 0) {
    st.message = { kind: 'error', text: '지금 다니는 대중교통 길을 찾지 못했습니다.' };
    return;
  }
  tripEvaluate(kind); // 처음이면 기준에 가장 맞는 길을 계획으로, 아니면 기준에 맞는 후보가 있을 때만 Agent
}

// ── 막차 시간표 ──
// 밤늦게 타는 구간의 시간표를 모은다. 받아 둔 것(7일)을 먼저 쓰고, 없는 것만 새로 받는다. 한도에 닿으면 멈추고 어림으로 둔다.
// 돌려주는 것: { find(kind, ids) → 첫차·막차, day: 요일 이름, usage } 또는 null(쓸 시간표가 없음)
async function lastRideTables(st, routes, clockMin) {
  if (!deps.fetchTimetable || !deps.savedTimetables) return null;
  const saved = deps.savedTimetables({ now: deps.now });
  let usage = null;
  for (const want of trip.lastRideLookups(st.plan ? [st.plan.route, ...routes] : routes, clockMin)) {
    const key = odsay.timetableKey(want.kind, want.ids);
    if (saved.has(key)) continue;
    try {
      const got = await deps.fetchTimetable(want.kind, want.ids, { now: deps.now });
      saved.set(key, got.data);
      usage = got.usage || usage;
    } catch (err) {
      if (err instanceof odsay.OdsayError && ['limit', 'auth', 'nokey'].includes(err.kind)) break; // 더 불러도 소용없다
    }
  }
  if (saved.size === 0) return null;
  const day = timetable.dayInfo(deps.now());
  const find = (kind, ids) => (kind === 'subway'
    ? timetable.subwayTable(saved.get(odsay.timetableKey('subway', ids)), ids.wayCode, day.type)
    : timetable.busTable(saved.get(odsay.timetableKey('bus', ids)), ids.stopID));
  return { find, day: day.label, usage };
}

// ── 기차도 비교하기 ──
// 목적지가 기차역인지. 저장해 둔 기차역 검색 결과에서 찾는다(호출하지 않는다).
function trainStation(st) {
  if (st.destTrain === undefined) st.destTrain = (deps.savedTrainStation && st.dest && deps.savedTrainStation(st.dest)) || null;
  return st.destTrain;
}

// [기차도 비교하기] 버튼을 보여 줄지: 실시간, 길을 찾았고, 아직 기차를 넣지 않았고, 목적지가 기차역일 때.
function trainOffer(st) {
  return Boolean(st.shown && st.routes && st.lastPoint && st.foundAtMin !== null && !st.train && !st.routes.some((r) => r.intercity) && trainStation(st));
}

// 기차 길을 지금 찾은 길들에 섞는다. 기차 길은 버튼을 누른 때에 만든 것이라, 그 뒤로 지난 시간만큼 줄인다.
function withTrain(st, routes, nowMin) {
  if (!st.train || st.train.routes.length === 0) return routes;
  const passed = Math.max(0, Math.floor(nowMin - st.train.at));
  const extra = st.train.routes.map((r) => {
    if (passed === 0) return r;
    const legs = trip.legsAfter(r, passed);
    return r.totalMin - passed > 0 ? { ...r, totalMin: r.totalMin - passed, ...(legs ? { legs: legs.map((l) => (l.timed ? { ...l, note: '' } : l)) } : { noTimes: true }) } : null;
  }).filter(Boolean);
  const all = [...routes, ...extra].sort((a, b) => a.totalMin - b.totalMin);
  return [...all.filter((r) => !r.ended), ...all.filter((r) => r.ended)];
}

// [기차도 비교하기 · 검색 2번 사용]: 기차 시각표 1번, 타는 역까지의 길 1번을 부른다(받아 둔 것이 있으면 부르지 않는다).
// 타는 역은 목적지 역과 바로 이어지는 역 가운데 지금 위치에서 가장 가까운 역이다. 다음 기차를 기다리는 시간을 넣어 길을 만들고, 찾아 둔 길들과 함께 다시 견준다.
// 계획은 바꾸지 않는다. 기차 길이 더 낫다면 Agent가 제안하고 사람이 승인하거나, 사람이 카드에서 직접 고른다.
async function tripTrain() {
  const st = state.trip.live;
  if (st.trainBusy || !trainOffer(st)) return { status: 409, body: { ok: false, text: '지금은 기차를 비교할 수 없습니다.' } };
  st.trainBusy = true;
  st.trainMessage = null;
  try {
    const dest = trainStation(st);
    const point = st.lastPoint;
    const start = [...dest.arrivals].sort((a, b) => live.meters(point, a) - live.meters(point, b))[0];
    const got = await deps.fetchTimetable('train', { startID: start.id, endID: dest.id }, { now: deps.now });
    let usage = got.usage;
    let heads = [null]; // 이미 타는 역에 있으면 역까지의 길이 필요 없다
    if (live.meters(point, start) > trip.REACH_M) {
      const head = await deps.searchRoutes({ from: point, to: { lat: start.lat, lng: start.lng } }, { gap: false }); // 사람이 버튼을 눌렀으므로 3분 쉬기를 따지지 않는다
      usage = head.usage || usage;
      const night = trip.withoutNightBuses(head.routes.filter((r) => !r.intercity), Math.floor(st.foundAtMin / 60));
      heads = trip.markLastRides(night.routes, st.foundAtMin).filter((r) => !r.ended);
      if (heads.length === 0) throw new odsay.OdsayError('none', '기차역까지 가는 대중교통 길을 찾지 못했습니다.');
    }
    const yeok = (n) => (n && !n.endsWith('역') ? `${n}역` : n);
    const station = { from: yeok(start.name), to: st.dest.name, fromPoint: { lat: start.lat, lng: start.lng }, toPoint: { lat: dest.lat, lng: dest.lng } };
    // 다른 길과 같은 눈금으로 견주려고, 길을 찾은 시각에 떠난다고 보고 계산한다.
    const built = trip.trainRoutes(heads, timetable.trains(got.data, timetable.dayInfo(deps.now(), { shift: false })), st.foundAtMin, station);
    st.usage = usage || st.usage;
    st.train = { routes: built, at: st.foundNowMin, from: station.from };
    if (built.length > 0) {
      st.routes = withTrain(st, st.routes.filter((r) => !r.viaTrain), st.foundNowMin);
      tripEvaluate('live');
    }
  } catch (err) {
    st.trainMessage = err instanceof odsay.OdsayError ? err.message : '기차를 찾는 중에 문제가 생겼습니다.';
  } finally {
    st.trainBusy = false;
  }
  return { status: 200, body: tripView('live') };
}

function startTripAgent(kind, { current, list, margin, ruled }, nowMin, c) {
  const deadlineAt = state.trip[kind].deadline ? state.trip[kind].deadline.at : null;
  // AI에게는 기준 이름과 코드가 계산한 여유만 글로 넘긴다.
  const context = {
    criteria: criteria.describe(c),
    ...(margin ? { deadline: margin.text, onTime: list.filter((x) => nowMin + x.route.totalMin <= deadlineAt).map((x) => x.id) } : {}),
  };
  const st = state.trip[kind];
  const mode = tripMode(kind);
  const run = {
    id: crypto.randomUUID(), kind: 'trip', mode, status: 'running', steps: [], proposal: null, keep: null, failure: null, decision: null, totalMs: null,
    ruled, // 내 규칙 때문에 뺀 길의 수
    reason: null, // 거절한 이유(코드)
    candidates: list.map((c) => ({ id: c.id, ...trip.summary(c.route), gainMin: c.gainMin, fareDiff: c.fareDiff || '' })),
    from: trip.summary(current.route, current.minutes), // 기록에는 노선, 시간, 환승, 걷는 거리만 남긴다
    to: null,
    apply: () => {
      const route = run.proposal.candidate.route;
      st.plan = { route, setAtMin: nowMin };
      st.shown = { minutes: route.totalMin, route };
    },
  };
  state.agent[mode] = run;
  tripAgent.run({ current, list, mode, context }, {
    askAi: deps.askAi,
    logFile: path.join(deps.outputDir, 'agent.jsonl'),
    timeoutMs: deps.agentTimeoutMs,
    runId: run.id,
  }).then((result) => {
    run.proposal = result.proposal;
    run.keep = result.keep;
    run.failure = result.failure;
    run.totalMs = result.totalMs;
    if (result.proposal) run.to = trip.summary(result.proposal.candidate.route);
  }, () => {
    run.failure = 'Agent를 실행하지 못했습니다';
  }).finally(() => {
    run.status = 'done';
  });
}

const ruledText = (n) => (n > 0 ? `내 규칙 때문에 길 ${n}개를 뺐습니다` : '');

// 화면에 보낼 때: 걸리는 시간과 요금을 글로 바꾼다. ("요금 3,400원", 모르면 빈 글)
const withTime = (c) => ({ ...c, time: trip.duration(c.minutes), fare: trip.fareText(c.fare, c.fareCalc) });

function presentTripAgent(run) {
  const p = run.proposal;
  return {
    id: run.id,
    kind: 'trip',
    status: run.status,
    candidates: run.candidates.map(withTime),
    failure: run.failure,
    decision: run.decision,
    seconds: run.totalMs === null ? null : Math.round(run.totalMs / 100) / 10,
    keep: run.keep,
    ruled: ruledText(run.ruled),
    // 거절한 뒤에 이유를 버튼으로 묻는다. 글은 받지 않는다.
    reasons: run.decision === 'rejected' && !run.reason ? rules.REASONS : null,
    reason: run.reason ? rules.REASONS.find((r) => r.code === run.reason).label : '',
    proposal: p && { byAi: p.byAi, id: p.id, ...withTime(trip.summary(p.candidate.route)), gainMin: p.candidate.gainMin, fareDiff: p.candidate.fareDiff || '', reason: p.reason, rejected: p.rejected },
  };
}

// 지도에 그릴 것. 좌표는 여기(화면으로 보내는 map 칸)에만 넣는다. 기록과 AI에게 보내는 글에는 넣지 않는다.
function tripMap(kind) {
  const st = state.trip[kind];
  if (!st.dest) return null;
  const pair = (p) => (trip.validPoint(p) ? [p.lat, p.lng] : null);
  // 파란 점: 재생은 그 상황의 가상 위치, 실시간은 직접 고른 곳 → 브라우저가 마지막으로 알려 준 위치 → 길을 찾은 곳
  const here = kind === 'replay' ? replayTrip.frames[st.index].position : st.origin || st.here || st.lastPoint;
  const run = state.agent[tripMode(kind)];
  const proposed = run && run.kind === 'trip' && run.status === 'done' && run.proposal && !run.decision ? run.proposal.candidate.route : null;
  return {
    tiles: kind === 'live', // 재생은 가상 자료라서 배경 지도를 받지 않는다
    origin: pair(here),
    dest: pair(st.dest),
    route: st.shown ? trip.mapLegs(st.shown.route, here, st.dest) : null,
    proposal: proposed ? trip.mapLegs(proposed, here, st.dest) : null, // 승인하거나 거절하면 사라진다
  };
}

// 화면에 보낼 내용. 좌표는 지도에 그릴 map 칸에만 들어 있다.
function tripView(kind) {
  const st = state.trip[kind];
  const mode = tripMode(kind);
  const out = { mode, notes: [], foot: [] };
  if (kind === 'replay') {
    const frame = replayTrip.frames[st.index];
    out.searchHint = replayTrip.search.hint;
    out.shortcuts = { home: true, recent: [] };
    if (st.dest) out.replay = { step: `${st.index + 1}/${replayTrip.frames.length}`, title: frame.title, clock: plan.clock(plan.toMin(frame.now)), isLast: st.index === replayTrip.frames.length - 1 };
  } else {
    const saved = places.load(placeOpts());
    out.shortcuts = { home: Boolean(saved.home), recent: saved.recent.map((r) => r.name) };
    out.refreshMs = REFRESH_MS;
  }
  out.dest = st.dest ? st.dest.name : null;
  out.origin = { manual: Boolean(st.origin), name: st.origin ? st.origin.name : null };
  out.results = st.results && {
    target: st.results.target,
    items: st.results.list.map((s, id) => ({ id, name: s.name, kind: KIND_LABELS[s.kind] || '', type: KIND_LABELS[s.kind] ? s.kind : 'other', badge: KIND_BADGES[s.kind] || '기타', area: s.area, line: s.line })),
    note: st.searchNote,
  };
  if (st.searchMessage) out.searchMessage = st.searchMessage;

  if (st.shown && st.dest) {
    const route = st.shown.route;
    const ride = route.intercity ? route.legs.find((l) => ['train', 'expressbus', 'intercitybus', 'air'].includes(l.type)) : null;
    const reaches = !route.intercity || !st.inter || st.inter.reaches;
    out.card = {
      // 도착역이 목적지와 다르면 큰 글씨는 "도착역까지"의 시간이다.
      headline: trip.headline(reaches ? st.dest.name : route.endName || st.dest.name, st.shown.minutes),
      // 막차가 끊겼을 수 있는 구간이 있으면 도착 시각을 믿을 수 없으므로 빼고, 대신 안내를 보여 준다.
      arrive: st.foundAtMin === null || route.ended ? '' : `${trip.clock(st.foundAtMin + st.shown.minutes)} 도착 예상`,
      warning: trip.lastRideWarning(route),
      caveat: ['예상', route.viaTrain ? '기차 기다리는 시간 포함' : '', ride ? `${trip.BADGES[ride.type]} 기다리는 시간 제외` : '', reaches ? '' : '역에서 목적지까지는 들어 있지 않습니다'].filter(Boolean).join(' · '),
      summary: `${route.label} · 환승 ${route.transfers}번 · 걷기 ${route.walkM}m`,
      fare: trip.fareText(route.fare, route.fareCalc), // "요금 3,400원부터", 대경선이 낀 길은 "요금 약 3,250원". 요금이 없는 길은 빈 글이고 화면은 칩을 뺀다
      fareNote: trip.fareNote(route), // 카드 아래 작은 글
      legs: trip.legCards(route),
      ...(route.noTimes ? { noTimes: true } : {}), // 구간 시각을 다시 계산할 수 없는 길: 화면이 구간 시각을 적지 않는다
    };
    out.options = tripOptions(kind); // 가장 빠른 길(맨 위)과 다른 길 카드, 바로가기 칩
    // 약속 시각: 여유는 코드가 계산한다. ("19:00까지 · 빠듯함")
    const spare = st.deadline ? criteria.margin(st.deadline.at, st.foundNowMin + st.shown.minutes) : null;
    if (spare) {
      out.card.deadline = { status: spare.status, text: `${trip.clock(st.deadline.clockMin)}까지 · ${spare.text}` };
      const noneOnTime = (st.routes || []).every((r) => st.foundNowMin + r.totalMin > st.deadline.at);
      if (spare.status === 'late' && noneOnTime) out.notes.push(`어떤 길로도 ${trip.clock(st.deadline.clockMin)}까지 도착하지 못합니다. 가장 덜 늦는 길입니다. ${-spare.spareMin}분 늦습니다.`);
    }
    if (st.foundAtMin !== null) out.foot.push(`${trip.clock(st.foundAtMin)}에 찾음`);
    if (kind === 'live') out.foot.push(st.origin ? '직접 고른 위치에서 찾았습니다' : `${trip.MOVE_M}m 넘게 움직이면 다시 찾습니다 (찾은 뒤 ${GAP_MIN}분은 쉽니다)`);
  }
  if (kind === 'live' && st.shown && st.lastRideBy) out.foot.push(`막차는 받아 둔 시간표로 확인 (${st.lastRideBy})`);
  // 목적지가 기차역이면 기차도 견줄 수 있다. 누르기 전에는 버튼, 누른 뒤에는 결과 한 줄.
  if (kind === 'live' && st.shown) {
    if (st.train) out.train = { text: st.train.routes.length > 0 ? `기차 포함 · ${st.train.from}에서 타는 다음 기차를 넣어 견줬습니다` : '지금 떠나서 탈 수 있는 기차가 오늘은 없습니다' };
    else if (trainOffer(st)) out.train = { button: '기차도 비교하기 · 검색 2번 사용' };
    if (st.trainMessage) out.train = { ...(out.train || {}), text: st.trainMessage, error: true };
  }
  if (kind === 'live' && st.usage) out.foot.push(`오늘 남은 검색 ${Math.max(0, st.usage.limit - st.usage.count)}번`);
  if (st.message) out.message = st.message;
  // 쉬는 중인데 보여 줄 길이 없으면, 로딩으로 두지 않고 언제 찾을 수 있는지 알린다.
  const waitSec = Math.ceil((st.waitUntil - deps.now()) / 1000);
  if (!st.message && st.dest && !st.shown && waitSec > 0) {
    const left = waitSec >= 60 ? `${Math.ceil(waitSec / 60)}분` : `${waitSec}초`;
    out.message = { kind: 'wait', text: `방금 다른 길을 찾아서 잠시 쉬는 중이에요. ${left} 뒤에 찾을 수 있어요.`, waitSec };
  }
  if (st.skippedM !== null && !st.origin) {
    out.notes.push(st.skippedAccM !== null
      ? `지난번에 길을 찾은 곳에서 ${st.skippedM}m 움직인 것으로 나오지만, 위치 오차(약 ${st.skippedAccM}m)보다 작아서 다시 찾지 않았습니다.`
      : `지난번에 길을 찾은 곳에서 ${st.skippedM}m 움직였습니다. ${trip.MOVE_M}m를 넘지 않아 다시 찾지 않았습니다.`);
  }
  if (st.waitText && waitSec > 0) out.notes.push(`${trip.MOVE_M}m 넘게 움직였지만 ${st.waitText} (길찾기 사이에 ${GAP_MIN}분을 쉽니다)`);
  // Agent가 제안하지 않은 이유. 거른 것은 코드다. 기준 줄 바로 아래에 보여 준다.
  // 제안할 후보가 따로 있을 때는 "제안하지 않았습니다"가 헷갈리므로 "후보에서 뺐습니다"라고 적는다.
  if (st.shown && st.filtered > 0) out.skipped = [`${st.filteredBeside ? '다른 ' : ''}더 빠른 길${st.filtered > 1 ? ` ${st.filtered}개` : ''}${st.filteredBeside ? '은' : '이 있지만'} 지금 기준(${criteria.describe(activeCriteria(kind))})에 맞지 않아 ${st.filteredBeside ? '후보에서 뺐습니다' : '제안하지 않았습니다'}`, st.filteredWhy].filter(Boolean).join(' · ');
  if (st.nightDropped > 0) out.notes.push(`심야버스 길 ${st.nightDropped}개는 뺐습니다`);
  if (st.shown && st.shown.route.intercity && st.inter) {
    if (st.inter.droppedFar > 0) out.notes.push(`도착역이 목적지에서 먼 길 ${st.inter.droppedFar}개는 뺐습니다`);
    if (st.inter.droppedMixed > 0) out.notes.push(`기차와 버스를 갈아타는 길 ${st.inter.droppedMixed}개는 갈아타는 사이의 이동 시간이 없어서 뺐습니다`);
  }
  if (st.source === 'cache') out.notes.push('같은 곳에서 찾은 적이 있어 저장해 둔 결과를 썼습니다.');
  if (st.source === 'sample') out.notes.push('만드는 동안 쓰는 저장된 응답입니다. 지금 위치에서 찾은 길이 아닙니다.');
  const run = state.agent[mode];
  if (run) out.agent = presentTripAgent(run);
  else if (st.shown && st.ruled > 0) out.ruled = ruledText(st.ruled); // 제안 카드가 없을 때(남은 후보가 없을 때)는 기준 아래에 적는다
  // 먼저 말 걸기: 화면이 배너, 탭 제목, 진동, (허락했으면) 시스템 알림으로 알린다.
  out.notices = tripNotices(kind);
  if (deps.now() < st.quietUntil) out.quiet = `${trip.clock(kstMinOfDay(st.quietUntil))}까지 조용히 하는 중`;
  // 내 기준, 오늘 사정, 약속 시각 (목적지를 고른 뒤에 보여 준다)
  if (st.dest) {
    const active = activeCriteria(kind);
    const ask = st.criteriaRun;
    const ruleAsk = st.ruleRun;
    out.prefs = {
      // 내 규칙: 승인해서 생긴 규칙들. 언제든 지울 수 있다.
      rules: rules.active(rulesStore(kind)).map((key) => ({ key, label: criteria.RULES[key].label })),
      ruleAsk: ruleAsk && {
        id: ruleAsk.id, status: ruleAsk.status, decision: ruleAsk.decision,
        seconds: ruleAsk.totalMs === null ? null : Math.round(ruleAsk.totalMs / 100) / 10,
        text: ruleAsk.proposal ? ruleAsk.proposal.text : '', // 문장은 AI가 쓴다
        rule: criteria.RULES[ruleAsk.key].label, // 어떤 규칙인지는 코드가 정한 그대로 함께 보여 준다
      },
      today: st.today ? `오늘 기준: ${criteria.describe(active)}` : '',
      situations: criteria.SITUATIONS,
      noteMax: criteria.NUM.noteMax,
      ask: ask && {
        id: ask.id, status: ask.status, decision: ask.decision, failure: ask.failure,
        seconds: ask.totalMs === null ? null : Math.round(ask.totalMs / 100) / 10,
        text: ask.proposal ? `이렇게 이해했어요: ${criteria.describe(ask.proposal)}. 오늘만 이 기준으로 찾을까요?` : '',
        note: ask.fallback ? 'AI의 답이 이 사정에 고를 수 있는 기준을 벗어나서, 정해 둔 기준을 썼습니다.' : '',
      },
      deadline: { choice: st.deadline ? st.deadline.choice : 'none', clock: st.deadline ? `${trip.clock(st.deadline.clockMin)}까지` : '' },
    };
  }
  const map = tripMap(kind);
  if (map) out.map = map;
  return out;
}

// 재생: 지금 상황(frame)의 가상 위치와 가상 길로 한 걸음 나아간다.
function replayTripStep() {
  const st = state.trip.replay;
  const frame = replayTrip.frames[st.index];
  const nowMin = plan.toMin(frame.now);
  return tripAdvance('replay', frame.position, nowMin, nowMin, async () => ({
    routes: odsay.parseRoutes({ result: { path: frame.paths } }),
    source: 'replay',
  }));
}

function resetTrip(kind) {
  state.trip[kind] = newTripState();
  if (kind === 'replay') state.replayRules = rules.memoryStore(); // 재생을 처음부터 다시 하거나 목적지를 바꾸면 연습으로 만든 규칙도 지운다 (시연 흐름에 섞이지 않게)
  state.agent[tripMode(kind)] = null;
}

// 길에 관한 것만 처음으로 돌린다. (목적지, 출발 위치, 검색 결과는 그대로)
function clearRoute(kind) {
  const st = state.trip[kind];
  const keep = { dest: st.dest, origin: st.origin, results: st.results, searchMessage: st.searchMessage, usage: st.usage, here: st.here, today: st.today, criteriaRun: st.criteriaRun, deadline: st.deadline, ruleRun: st.ruleRun, quietUntil: st.quietUntil, destTrain: st.destTrain };
  state.trip[kind] = { ...newTripState(), ...keep };
  state.agent[tripMode(kind)] = null;
}

// 지금 아는 위치로 길을 찾는다. 동시에 여러 번 와도 길찾기는 한 번만 한다.
async function tripLocate(kind, point, accuracyM = 0) {
  const st = state.trip[kind];
  if (!st.dest) return;
  if (kind === 'replay') return replayTripStep();
  if (trip.validPoint(point)) st.here = { lat: point.lat, lng: point.lng, atMs: deps.now(), accuracyM };
  // 출발 위치: 직접 고른 곳 → 방금 받은 위치 → 조금 전에 받아 둔 위치(5분 안)
  const known = st.here && deps.now() - st.here.atMs <= HERE_MAX_AGE_MS ? { lat: st.here.lat, lng: st.here.lng } : null;
  const from = st.origin ? { lat: st.origin.lat, lng: st.origin.lng } : trip.validPoint(point) ? point : known;
  if (!trip.validPoint(from)) return;
  if (!st.busy) {
    const nowMs = deps.now();
    // 직접 고른 출발 위치에는 오차가 없다. 받아 둔 위치를 다시 쓸 때는 그때의 오차를 쓴다.
    const acc = st.origin ? 0 : trip.validPoint(point) ? accuracyM : (st.here && st.here.accuracyM) || 0;
    st.busy = tripAdvance('live', from, nowMs / 60000, kstMinOfDay(nowMs), () => tripSearch(st, from), acc).finally(() => { st.busy = null; });
  }
  await st.busy;
}

const HERE_MAX_AGE_MS = 5 * 60 * 1000; // 받아 둔 위치는 이 시간 안에만 다시 쓴다
const isStation = (s) => s.kind === 'train' || s.kind === 'subway';
const kindOfBody = (body) => (body && body.mode === 'trip' ? 'live' : 'replay');

// 이름으로 역·정류장을 찾는다. 검색어는 기록하지 않는다. target: 'dest'(목적지) | 'origin'(출발 위치)
async function tripFind(body) {
  const kind = kindOfBody(body);
  const st = state.trip[kind];
  const q = typeof (body && body.q) === 'string' ? body.q.trim().slice(0, 30) : '';
  const target = body && body.target === 'origin' && kind === 'live' ? 'origin' : 'dest';
  st.results = null;
  st.searchMessage = null;
  st.searchNote = null;
  if ([...q].length < 2) {
    st.searchMessage = { kind: 'empty', text: '검색어를 두 글자 이상 넣어 주세요.' };
    return tripView(kind);
  }
  let list;
  if (kind === 'replay') {
    list = replayTrip.search.results; // 재생에서는 무엇을 검색하든 가상 결과가 나온다
  } else {
    try {
      const found = await deps.searchStations(q);
      list = found.stations;
      if (found.usage) st.usage = found.usage;
      // 기차역은 "역"이 빠진 이름으로 따로 등록돼 있다. 검색어가 "역"으로 끝나는데 기차역·지하철역이 없을 때만
      // "역"을 뗀 이름으로 기차역을 한 번 더 찾아 합친다. (이때는 검색 한 번에 두 번을 쓴다)
      const bare = q.endsWith('역') ? q.slice(0, -1).trim() : '';
      if ([...bare].length >= 2 && !list.some(isStation)) {
        try {
          const trains = await deps.searchTrainStations(bare);
          list = [...trains.stations, ...list];
          if (trains.usage) st.usage = trains.usage;
          if (trains.source === 'api' && found.source === 'api') st.searchNote = '기차역을 함께 찾느라 검색을 두 번 썼습니다.';
        } catch (err) {
          if (err instanceof odsay.OdsayError && err.kind === 'limit') st.searchNote = '오늘 한도를 다 써서 기차역은 찾지 못했습니다.';
          else st.searchNote = '기차역은 찾지 못했습니다. 역 앞 정류장을 고를 수 있습니다.';
        }
      }
      // 기차역과 지하철역을 버스 정류장보다 위에 둔다.
      list = [...list.filter(isStation), ...list.filter((s) => !isStation(s))];
    } catch (err) {
      st.searchMessage = { kind: 'error', text: err instanceof odsay.OdsayError ? err.message : '검색하는 중에 문제가 생겼습니다.' };
      return tripView(kind);
    }
  }
  if (list.length === 0) st.searchMessage = { kind: 'empty', text: '찾은 곳이 없습니다. 역이나 정류장 이름으로 다시 검색해 주세요.' };
  else st.results = { target, list: list.slice(0, 20) };
  return tripView(kind);
}

function setDest(kind, place, remember) {
  const st = state.trip[kind];
  st.dest = { name: place.name, lat: place.lat, lng: place.lng };
  st.results = null;
  st.searchMessage = null;
  clearRoute(kind);
  state.trip[kind].deadline = null; // 약속 시각은 목적지를 고른 뒤에 다시 정한다
  state.trip[kind].destTrain = undefined; // 새 목적지가 기차역인지는 다시 찾아본다
  if (remember && kind === 'live') places.addRecent(place, placeOpts());
}

// 검색 결과에서 하나를 고른다. 목적지를 고르면 최근 고른 곳에 넣고, 출발 위치를 고르면 "직접 고른 위치"가 된다.
async function tripChoose(body) {
  const kind = kindOfBody(body);
  const st = state.trip[kind];
  const place = st.results && Number.isInteger(body && body.id) ? st.results.list[body.id] : null;
  if (!place) return { status: 404, body: { ok: false, text: '고를 수 없는 곳입니다. 다시 검색해 주세요.' } };
  if (st.results.target === 'origin') {
    st.origin = { name: place.name, lat: place.lat, lng: place.lng };
    st.results = null;
    clearRoute(kind);
  } else {
    setDest(kind, place, true);
  }
  await tripLocate(kind, null);
  return { status: 200, body: tripView(kind) };
}

// 바로가기: 집, 최근 고른 곳
async function tripShortcut(body) {
  const kind = kindOfBody(body);
  let place = null;
  if (kind === 'replay') place = body && body.which === 'home' ? replayTrip.home : null;
  else {
    const saved = places.load(placeOpts());
    if (body && body.which === 'home') place = saved.home;
    if (body && body.which === 'recent' && Number.isInteger(body.index)) place = saved.recent[body.index] || null;
  }
  if (!place) return { status: 404, body: { ok: false, text: '저장된 곳이 없습니다.' } };
  setDest(kind, place, body.which === 'recent');
  await tripLocate(kind, null);
  return { status: 200, body: tripView(kind) };
}

// 실시간: 브라우저가 보낸 지금 위치를 받는다. 위치는 메모리에만 두고 기록하지 않는다.
async function tripPosition(body) {
  const point = { lat: body && body.lat, lng: body && body.lng };
  if (!trip.validPoint(point)) return { status: 400, body: { ok: false, text: '위치 값이 올바르지 않습니다.' } };
  await tripLocate('live', point, accuracyOf(body && body.accuracy));
  return { status: 200, body: tripView('live') };
}

// ── 내 기준, 오늘 사정, 약속 시각 ──

// [이 길로 가기]: 사람이 카드에서 직접 고른 길로 계획을 바꾼다. AI의 제안이 아니라서 승인 없이 바뀌고, 기록에 "사람이 고름"으로 남는다.
// 고른 길의 종류(which: fast / fare / transfers / walk)가 Agent의 기준이 된다. 오늘만 쓰던 기준이 있으면 끝낸다.
function pickRoute(body) {
  const kind = kindOfBody(body);
  const st = state.trip[kind];
  const which = body && body.kind;
  if (!criteria.isKey(which)) return { status: 400, body: { ok: false, text: '고를 수 없는 길입니다.' } };
  const best = st.routes && st.shown ? criteria.bestOf(tripPool(st), which) : null;
  if (!best) return { status: 404, body: { ok: false, text: '지금 고를 수 있는 길이 아닙니다.' } };
  const from = trip.summary(st.shown.route, st.shown.minutes);
  if (!best.keep) { // 지금 가는 길이 그 종류에서 가장 좋으면 계획은 그대로 두고 기준만 바꾼다
    st.plan = { route: best, setAtMin: st.foundNowMin };
    st.shown = { minutes: best.totalMin, route: best };
  }
  Object.assign(st, { base: which, today: null, criteriaRun: null });
  state.agent[tripMode(kind)] = null; // 보던 제안은 지난 계획과 견준 것이라 지운다
  approval.recordPick({ mode: tripMode(kind), pick: criteria.KIND_LABELS[which], from, to: trip.summary(st.shown.route, st.shown.minutes) }, approvalLog());
  tripEvaluate(kind);
  return { status: 200, body: tripView(kind) };
}

// 견줄 길들: 방금 찾은 길들. 지금 가는 길이 그 안에 없으면(다시 찾은 결과에서 빠진 경우) 남은 시간으로 바꿔 함께 견준다.
const sameRoute = (a, b) => a === b || Boolean(a.signature && a.signature === b.signature);
function tripPool(st) {
  const routes = st.routes || [];
  if (routes.length === 0 || routes.some((r) => sameRoute(r, st.shown.route))) return routes;
  return [...routes, { ...st.shown.route, totalMin: st.shown.minutes, keep: true }];
}

// 화면에 보여 줄 길들. 맨 앞은 언제나 가장 빠른 길이고, 그 아래에 가장 싼 길, 환승 적은 길, 덜 걷는 길(같은 길은 하나로 합침)이 온다.
// 지금 가는 길이 그 안에 없으면(더 나은 길이 새로 생긴 경우) "지금 가는 길"로 따로 넣는다. 차이는 코드가 계산한다.
function tripOptions(kind) {
  const st = state.trip[kind];
  const cur = st.shown.route;
  const isCur = (r) => Boolean(r.keep) || sameRoute(r, cur);
  const list = criteria.highlights(tripPool(st));
  if (list.length === 0) return null;
  const fastest = list[0].route;
  if (!list.some((x) => isCur(x.route))) list.splice(1, 0, { route: cur, kinds: [] });
  const value = { fare: (r) => trip.fareText(r.fare, r.fareCalc).replace(/^요금 /, ''), transfers: (r) => `${r.transfers}번`, walk: (r) => `${r.walkM}m` };
  const cards = list.map((x) => {
    const current = isCur(x.route);
    const minutes = current ? st.shown.minutes : x.route.totalMin;
    const first = x.route === fastest;
    const names = first
      ? (x.kinds.length > 1 ? x.kinds.map((k) => criteria.KIND_BADGES[k]).join(' · ') : criteria.KIND_LABELS.fast)
      : x.kinds.map((k) => criteria.KIND_LABELS[k]).join(' · ');
    return {
      id: x.kinds[0] || 'current', kinds: x.kinds, current, fastest: first,
      label: [names, current && !first ? '지금 가는 길' : ''].filter(Boolean).join(' · '),
      scope: !first ? '' : st.train && st.train.routes.length > 0 ? '기차 포함' : !fastest.intercity ? '버스·지하철·전철 기준' : '', // 기차를 비교에 넣기 전과 뒤
      title: x.route.label,
      time: trip.duration(minutes),
      arrive: st.foundAtMin === null || x.route.ended ? '' : `${trip.clock(st.foundAtMin + minutes)} 도착 예상`,
      warning: trip.lastRideWarning(x.route),
      diff: first ? '' : criteria.diffText(fastest, x.route, minutes),
      facts: [`환승 ${x.route.transfers}번`, `걷기 ${x.route.walkM}m`, trip.fareText(x.route.fare, x.route.fareCalc)].filter(Boolean),
      legs: trip.legCards(x.route),
    };
  });
  const chips = ['fare', 'transfers', 'walk'].map((k) => {
    const card = cards.find((c) => c.kinds.includes(k));
    return card && !card.fastest ? { kind: k, target: card.id, text: `${criteria.KIND_LABELS[k]} · ${value[k](list.find((x) => x.kinds.includes(k)).route)}` } : null;
  }).filter(Boolean);
  return { cards, chips, criterion: st.base !== criteria.DEFAULT && !st.today ? `지금 기준: ${criteria.LABELS[st.base]}` : '' };
}

// [되돌리기]: 오늘만 쓰던 기준을 끝내고 내 기준으로 돌아간다.
function revertCriteria(body) {
  const kind = kindOfBody(body);
  Object.assign(state.trip[kind], { today: null, criteriaRun: null });
  tripEvaluate(kind);
  return { status: 200, body: tripView(kind) };
}

// 오늘 사정 한 줄: AI가 기준으로 바꿔 제안한다. 여기서는 기준을 바꾸지 않는다. 승인한 뒤 changePlan 을 거쳐서만 바뀐다.
// 사정 글은 메모리에도 남기지 않고 AI에게만 보낸다. 기록에는 글자 수만 남는다.
function tellSituation(body) {
  const kind = kindOfBody(body);
  const st = state.trip[kind];
  const mode = tripMode(kind);
  const note = typeof (body && body.note) === 'string' ? criteriaAgent.cleanNote(body.note) : '';
  if (!note) return { status: 400, body: { ok: false, text: '오늘 사정을 한 줄로 적어 주세요.' } };
  const allowed = criteria.allowedFor(note); // 칩이면 그 칩에 고를 수 있는 기준만. 직접 쓴 글이면 제한 없음
  const run = {
    id: crypto.randomUUID(), kind: 'criteria', mode, status: 'running', proposal: null, failure: null, decision: null, totalMs: null, fallback: false,
    from: { criteria: criteria.describe(activeCriteria(kind)) },
    to: null,
    apply: () => {
      st.today = { ...run.proposal, day: kstDay(deps.now()) };
      tripEvaluate(kind);
    },
  };
  st.criteriaRun = run;
  criteriaAgent.run({ note, mode, allowed }, {
    askAi: deps.askAi,
    logFile: path.join(deps.outputDir, 'agent.jsonl'),
    timeoutMs: deps.agentTimeoutMs,
    runId: run.id,
  }).then((result) => {
    run.proposal = result.proposal;
    run.failure = result.failure;
    run.totalMs = result.totalMs;
    run.fallback = Boolean(result.fallback);
    if (result.proposal) run.to = { criteria: criteria.describe(result.proposal) };
  }, () => {
    run.failure = 'Agent를 실행하지 못했습니다';
  }).finally(() => {
    run.status = 'done';
  });
  return { status: 200, body: tripView(kind) };
}

// ── 거절에서 배우기 ──

// 거절한 이유(버튼의 코드)를 받는다. 승인 기록에 코드만 남긴다. 같은 이유가 7일 안에 두 번 쌓이면 규칙을 물어본다.
function rejectReason(body) {
  const kind = kindOfBody(body);
  const st = state.trip[kind];
  const mode = tripMode(kind);
  const run = state.agent[mode];
  if (!rules.isReason(body && body.reason)) return { status: 400, body: { ok: false, text: '고를 수 없는 이유입니다.' } };
  if (!run || run.kind !== 'trip' || run.id !== body.proposalId || run.decision !== 'rejected') return { status: 404, body: { ok: false, text: '거절한 제안이 아닙니다.' } };
  if (run.reason) return { status: 409, body: { ok: false, text: '이미 이유를 골랐습니다.' } };
  run.reason = body.reason;
  approval.recordNote({ kind: 'reason', proposalId: run.id, mode, reason: body.reason }, approvalLog());
  const key = rules.addRejection(rulesStore(kind), body.reason, deps.now());
  const pending = st.ruleRun && !st.ruleRun.decision;
  if (key && !pending) startRuleAgent(kind, key);
  return { status: 200, body: tripView(kind) };
}

// 규칙을 만들자고 묻는다. 어떤 규칙인지는 코드가 정했고(key), AI는 묻는 문장만 쓴다. 승인 전에는 규칙이 생기지 않는다.
function startRuleAgent(kind, key) {
  const st = state.trip[kind];
  const mode = tripMode(kind);
  const store = rulesStore(kind);
  const labels = rules.active(store).map((k) => criteria.RULES[k].label);
  const run = {
    id: crypto.randomUUID(), kind: 'rule', mode, status: 'running', key, proposal: null, failure: null, decision: null, totalMs: null,
    from: { rules: labels },
    to: { rules: [...labels, criteria.RULES[key].label] },
    apply: () => {
      rules.addRule(store, key, deps.now());
      tripEvaluate(kind);
    },
    onReject: () => rules.decline(store, key, deps.now()), // 7일 동안 같은 규칙을 다시 묻지 않는다
  };
  st.ruleRun = run;
  ruleAgent.run({ key, mode }, {
    askAi: deps.askAi,
    logFile: path.join(deps.outputDir, 'agent.jsonl'),
    timeoutMs: deps.agentTimeoutMs,
    runId: run.id,
  }).then((result) => {
    run.proposal = result.proposal;
    run.totalMs = result.totalMs;
  }, () => {
    run.proposal = { key, text: criteria.RULES[key].ask, byAi: false };
  }).finally(() => {
    run.status = 'done';
  });
}

// "내 규칙"에서 지우기: 사람이 직접 하는 일이라 승인이 필요 없다. 지웠다는 기록을 남긴다.
function removeRule(body) {
  const kind = kindOfBody(body);
  const key = body && body.key;
  if (!criteria.isRule(key)) return { status: 400, body: { ok: false, text: '지울 수 없는 규칙입니다.' } };
  if (rules.removeRule(rulesStore(kind), key)) {
    approval.recordNote({ kind: 'rule-removed', by: '사람이 지움', mode: tripMode(kind), rule: criteria.RULES[key].label }, approvalLog());
    tripEvaluate(kind);
  }
  return { status: 200, body: tripView(kind) };
}

// "30분 동안 조용히" / "다시 알리기"
function setQuiet(body) {
  const kind = kindOfBody(body);
  state.trip[kind].quietUntil = body && body.on === false ? 0 : deps.now() + QUIET_MIN * 60 * 1000;
  return { status: 200, body: tripView(kind) };
}

// 재생의 "거절 연습": 시연 흐름과 따로, 마지막 상황(급행버스가 생김)을 처음 계획으로 다시 만들어 Agent의 제안을 다시 받는다.
// 누를 때마다 새 제안이 나오므로 "거절 → 이유 → 두 번째 거절 → 규칙 제안 → 승인"을 볼 수 있다. 재생의 규칙은 메모리에만 있다.
async function replayPractice() {
  const st0 = state.trip.replay;
  if (!st0.dest) return { status: 400, body: { ok: false, text: '목적지를 먼저 골라 주세요.' } };
  const pending = state.agent['trip-replay'];
  if (pending && (pending.status === 'running' || (pending.proposal && !pending.decision))) return { status: 200, body: tripView('replay') }; // 보던 제안을 먼저 결정한다
  clearRoute('replay');
  const st = state.trip.replay;
  Object.assign(st, { base: criteria.DEFAULT, today: null, criteriaRun: null, deadline: null });
  st.index = 0;
  await replayTripStep();
  st.index = replayTrip.frames.length - 1;
  await replayTripStep();
  return { status: 200, body: tripView('replay') };
}

// "몇 시까지?": 상관없음 / 30분 뒤 / 1시간 뒤 / 시각 고르기("HH:MM"). 여유는 코드가 계산한다.
const DEADLINE_AFTER = { in30: 30, in60: 60 };
function setDeadline(body) {
  const kind = kindOfBody(body);
  const st = state.trip[kind];
  if (!st.dest) return { status: 400, body: { ok: false, text: '목적지를 먼저 골라 주세요.' } };
  // 지금 시각: 재생은 그 상황의 가상 시각, 실시간은 진짜 시각
  const nowMs = deps.now();
  const replayNow = kind === 'replay' ? plan.toMin(replayTrip.frames[st.index].now) : null;
  const nowMin = kind === 'replay' ? replayNow : nowMs / 60000;
  const clockNow = kind === 'replay' ? replayNow : kstMinOfDay(nowMs);
  const choice = body && body.choice;
  let after = null;
  if (choice === 'none') st.deadline = null;
  else if (Object.hasOwn(DEADLINE_AFTER, String(choice))) after = DEADLINE_AFTER[choice];
  else if (choice === 'at' && typeof body.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) {
    const [h, m] = body.time.split(':').map(Number);
    after = (h * 60 + m - clockNow + 1440) % 1440; // 이미 지난 시각이면 내일의 그 시각
  } else return { status: 400, body: { ok: false, text: '고를 수 없는 시각입니다.' } };
  if (after !== null) st.deadline = { at: Math.floor(nowMin) + after, choice, clockMin: (clockNow + after) % 1440 };
  tripEvaluate(kind, { silent: true }); // 내가 방금 정한 것은 화면에 바로 보이므로 따로 알리지 않는다
  return { status: 200, body: tripView(kind) };
}

// "지금 위치를 집으로 저장": data/private/ 에만 저장한다.
function saveHome(body) {
  const point = { lat: body && body.lat, lng: body && body.lng };
  if (!trip.validPoint(point)) return { status: 400, body: { ok: false, text: '위치 값이 올바르지 않습니다.' } };
  places.setHome(point, placeOpts());
  return { status: 200, body: tripView('live') };
}

function replayView() {
  const frame = replay.frames[state.replayIndex];
  const snapshot = agent.replaySnapshot(replay, state.replayIndex);
  const { arrivals, nowMin } = snapshot;
  const base = {
    mode: 'replay',
    context: `${state.replayIndex + 1}/${replay.frames.length} · ${frame.title} · 지금 ${plan.clock(nowMin)}`,
    isLast: state.replayIndex === replay.frames.length - 1,
  };
  let view;
  try {
    view = plan.buildView({ ...snapshot, plan: state.replayPlan });
  } catch (err) {
    return { ...base, message: { kind: 'error', text: `재생 자료를 계산하지 못했습니다. ${err.message}` } };
  }
  state.replayPlan = view.plan;
  const out = { ...base, ...present(view) };
  const run = syncAgent('replay', `replay:${state.replayIndex}`, view, snapshot);
  if (run) out.agent = presentAgent(run);
  if (arrivals.length === 0) out.message = { kind: 'empty', text: '지금 오고 있는 버스가 없습니다.' };
  return out;
}

async function liveView() {
  const my = readJson(ROUTE_FILE);
  if (!my) {
    return { mode: 'live', message: { kind: 'error', text: '내 경로 설정 파일(data/private/my-route.json)을 읽지 못했습니다.' } };
  }
  // 걷는 시간이 비어 있으면 하나씩 물어본다.
  for (const field of Object.keys(WALK_QUESTIONS)) {
    if (typeof my[field] !== 'number') {
      return { mode: 'live', ask: { field, question: WALK_QUESTIONS[field], choices: WALK_CHOICES } };
    }
  }
  const found = readJson(FOUND_FILE);
  if (!found || !Array.isArray(found.boardStops) || found.boardStops.length === 0 || !Array.isArray(found.buses) || found.buses.length === 0) {
    return { mode: 'live', message: { kind: 'error', text: '정류장과 버스 목록이 없습니다. 먼저 터미널에서 node check.js 를 실행해 주세요.' } };
  }

  // 같은 정류장은 30초보다 자주 조회하지 않는다.
  if (!state.liveFetch || Date.now() - state.liveFetch.at >= REFRESH_MS - 1000) {
    state.liveFetch = { at: Date.now(), result: await live.fetchArrivals(found.boardStops, found.buses) };
  }
  const { result, at } = state.liveFetch;
  const ageSec = Math.floor((Date.now() - at) / 1000);

  const nowMin = nowMinKst();
  const arriveByMin = plan.toMin(my.arriveBy);
  const base = {
    mode: 'live',
    context: `${my.board.name} → ${my.alight.name} · 지금 ${plan.clock(nowMin)} · 30초마다 새로 고침`,
    refreshMs: REFRESH_MS,
  };

  // 오류: 조회한 곳이 모두 실패했다. 계획은 건드리지 않는다.
  if (result.errors.length >= result.asked) {
    return { ...base, message: { kind: 'error', text: '버스 정보를 가져오지 못했습니다. 30초 뒤에 다시 시도합니다.', detail: result.errors[0].message } };
  }

  const snapshot = agent.liveSnapshot({ my, result, ageSec, nowMin });
  const { arrivals, judgeLate } = snapshot;

  let view;
  try {
    view = plan.buildView({ ...snapshot, plan: state.livePlan, maxShiftMin: SAME_BUS_SHIFT_MIN });
  } catch (err) {
    return { ...base, message: { kind: 'error', text: `내 경로 설정값을 확인해 주세요. ${err.message}` } };
  }
  state.livePlan = view.plan;

  const out = { ...base, ...present(view), notes: [] };
  const run = syncAgent('live', 'live', view, snapshot);
  if (run) out.agent = presentAgent(run);
  if (arrivals.length === 0) {
    // 오류가 아니라, 오는 버스가 없는 것이다.
    out.message = { kind: 'empty', text: '지금 오고 있는 버스가 없습니다. 30초마다 다시 확인합니다.' };
  }
  if (state.liveAgentHold === 'same') out.notes.push('이 버스로는 Agent가 이미 한 번 찾아봤습니다. 다시 돌리지 않습니다.');
  if (state.liveAgentHold === 'cooldown') out.notes.push('Agent가 돈 지 5분이 지나지 않아 다시 돌리지 않습니다.');
  if (result.errors.length > 0) out.notes.push('일부 자료를 가져오지 못해서, 빠진 버스가 있을 수 있습니다.');
  if (!judgeLate) out.notes.push(`${plan.clock(arriveByMin)}가 지나서 지각 판단은 하지 않습니다. 지금 오는 버스와 나갈 시각만 보여 줍니다.`);
  return out;
}

function saveWalkTime(body) {
  const field = body && body.field;
  const minutes = body && body.minutes;
  if (!Object.hasOwn(WALK_QUESTIONS, String(field)) || !WALK_CHOICES.includes(minutes)) {
    return { ok: false, text: '고를 수 없는 값입니다.' };
  }
  const my = readJson(ROUTE_FILE);
  if (!my) return { ok: false, text: '내 경로 설정 파일을 읽지 못했습니다.' };
  my[field] = minutes;
  fs.writeFileSync(ROUTE_FILE, JSON.stringify(my, null, 2) + '\n');
  state.livePlan = null;
  state.agent.live = null;
  return { ok: true };
}

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, {
    ...extra,
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'self'; img-src 'self' data: ${TILE_ORIGIN}`,
  });
  res.end(body);
}
const sendJson = (res, status, data, extra) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(data), extra);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      text += chunk;
      if (text.length > 1000) reject(new Error('too long'));
    });
    req.on('end', () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

// 휴대폰에서 열기를 확인하는 기록 (PHONE=1 일 때만, 터미널에만 적는다).
// 요청이 여기까지 왔는지와 답한 번호를 본다. 터널 주소, 접속 번호, 쿠키 값, 검색어, 좌표는 적지 않는다(있는지 없는지만).
function phoneLog(req, res, started) {
  const host = String(req.headers.host || '').toLowerCase();
  const port = server.address().port;
  const local = host === `${HOST}:${port}` || host === `localhost:${port}`;
  const from = local ? '컴퓨터 주소' : TUNNEL_HOST.test(host) ? '터널 주소' : '모르는 주소';
  const cookie = String(req.headers.cookie || '');
  const origin = req.headers.origin;
  const facts = [
    from,
    !viaTunnel(req, host, port) ? '접속 번호 필요 없음' : deps.gate.passed(cookie) ? '접속 번호 통과함' : '접속 번호 통과 안 함',
    origin === undefined ? 'Origin 없음' : origin === `https://${host}` || origin === `http://${host}` ? 'Origin 같은 주소' : 'Origin 다른 주소',
    req.headers['cf-ray'] ? 'Cloudflare 거침' : 'Cloudflare 안 거침',
  ];
  const time = new Date(deps.now() + 9 * 3600 * 1000).toISOString().slice(11, 19);
  const pathOnly = String(req.url || '').split('?')[0].slice(0, 60);
  deps.phoneLog(`[휴대폰 확인] ${time} ${req.method} ${pathOnly} → ${res.statusCode} · ${facts.join(' · ')} · ${Date.now() - started}ms`);
}

const server = http.createServer(async (req, res) => {
  if (deps.phone === true) {
    const started = Date.now();
    res.on('finish', () => phoneLog(req, res, started));
    res.on('close', () => { if (!res.writableFinished) deps.phoneLog(`[휴대폰 확인] ${req.method} ${String(req.url || '').split('?')[0].slice(0, 60)} → 답을 다 보내기 전에 연결이 끊김`); });
  }
  try {
    // 다른 사이트가 이 서버를 몰래 부르지 못하게, 주소가 내 컴퓨터일 때만 답한다. (PHONE=1 이면 터널 주소도)
    const host = String(req.headers.host || '').toLowerCase();
    const port = server.address().port;
    if (!allowedHost(host, port)) return send(res, 403, 'text/plain; charset=utf-8', '허용되지 않은 주소입니다.');
    const url = new URL(req.url, `http://${HOST}:${port}`);

    // 터널로 온 요청은 접속 번호를 통과한 쿠키가 있어야 한다. 없으면 번호 입력 화면만 보여 주고, /api 는 401 로 답한다.
    if (viaTunnel(req, host, port) && !deps.gate.passed(req.headers.cookie)) {
      if (req.method === 'POST' && url.pathname === '/api/login') {
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { ok: false });
        const tried = deps.gate.enter((await readBody(req)).code);
        if (tried.ok) return sendJson(res, 200, { ok: true }, { 'Set-Cookie': deps.gate.setCookie(tried.token) });
        if (tried.locked) return sendJson(res, 429, { ok: false, text: `번호를 여러 번 틀려서 잠겼습니다. ${tried.waitMin}분 뒤에 다시 해 주세요.` });
        return sendJson(res, 401, { ok: false, text: `번호가 맞지 않습니다. ${tried.left}번 더 틀리면 10분 동안 잠깁니다.` });
      }
      if (req.method === 'GET' && OPEN_FILES[url.pathname]) {
        const [name, type] = OPEN_FILES[url.pathname];
        return send(res, 200, type, fs.readFileSync(path.join(PUBLIC_DIR, name)));
      }
      if (url.pathname.startsWith('/api/')) return sendJson(res, 401, { ok: false, login: true, message: { kind: 'error', text: '접속 번호가 필요합니다.' } });
      return send(res, 401, LOGIN_PAGE[1], fs.readFileSync(path.join(PUBLIC_DIR, LOGIN_PAGE[0])));
    }
    if (req.method === 'POST' && url.pathname === '/api/login') return sendJson(res, 200, { ok: true }); // 이미 통과했거나 번호가 필요 없는 주소

    if (req.method === 'GET' && (FILES[url.pathname] || OPEN_FILES[url.pathname])) {
      const [name, type] = FILES[url.pathname] || OPEN_FILES[url.pathname];
      return send(res, 200, type, fs.readFileSync(path.join(PUBLIC_DIR, name)));
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return sendJson(res, 200, url.searchParams.get('mode') === 'live' ? await liveView() : replayView());
    }
    if (req.method === 'GET' && url.pathname === '/api/trip/state') {
      return sendJson(res, 200, tripView(url.searchParams.get('mode') === 'trip' ? 'live' : 'replay'));
    }
    if (req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { ok: false });
      const body = await readBody(req);
      if (url.pathname === '/api/replay/next') {
        state.replayIndex = (state.replayIndex + 1) % replay.frames.length;
        if (state.replayIndex === 0) { // 처음부터 다시
          state.replayPlan = null;
          state.agent.replay = null;
        }
        return sendJson(res, 200, replayView());
      }
      if (url.pathname === '/api/trip/replay/next') {
        const st = state.trip.replay;
        if (!st.dest) return sendJson(res, 200, tripView('replay'));
        const index = (st.index + 1) % replayTrip.frames.length;
        if (index === 0) resetTrip('replay'); // 처음부터 다시: 검색부터
        else {
          st.index = index;
          await replayTripStep();
        }
        return sendJson(res, 200, tripView('replay'));
      }
      if (url.pathname === '/api/trip/search') return sendJson(res, 200, await tripFind(body));
      if (url.pathname === '/api/trip/choose' || url.pathname === '/api/trip/shortcut' || url.pathname === '/api/trip/position' || url.pathname === '/api/trip/home') {
        const run = { '/api/trip/choose': tripChoose, '/api/trip/shortcut': tripShortcut, '/api/trip/position': tripPosition, '/api/trip/home': saveHome }[url.pathname];
        const result = await run(body);
        return sendJson(res, result.status, result.body);
      }
      if (url.pathname === '/api/trip/train') {
        const result = await tripTrain();
        return sendJson(res, result.status, result.body);
      }
      if (url.pathname === '/api/trip/replay/practice') {
        const result = await replayPractice();
        return sendJson(res, result.status, result.body);
      }
      const prefs = { '/api/trip/reject-reason': rejectReason, '/api/trip/rules/remove': removeRule, '/api/trip/quiet': setQuiet, '/api/trip/pick': pickRoute, '/api/trip/criteria/revert': revertCriteria, '/api/trip/situation': tellSituation, '/api/trip/deadline': setDeadline }[url.pathname];
      if (prefs) {
        const result = prefs(body);
        return sendJson(res, result.status, result.body);
      }
      if (url.pathname === '/api/trip/origin/clear') { // 직접 고른 위치를 지우고 다시 브라우저 위치를 쓴다
        const kind = kindOfBody(body);
        state.trip[kind].origin = null;
        state.trip[kind].results = null;
        clearRoute(kind);
        return sendJson(res, 200, tripView(kind));
      }
      if (url.pathname === '/api/trip/retry') { // "다시 시도": 지금 아는 위치(직접 고른 곳이나 받아 둔 위치)로 다시 찾는다
        const kind = kindOfBody(body);
        await tripLocate(kind, null);
        return sendJson(res, 200, tripView(kind));
      }
      if (url.pathname === '/api/trip/reset') { // 목적지를 지우고 검색 화면으로
        const kind = kindOfBody(body);
        const { origin, usage, here, today, ruleRun, quietUntil } = state.trip[kind]; // 승인한 오늘 기준은 목적지를 바꿔도 그대로 둔다
        resetTrip(kind);
        Object.assign(state.trip[kind], { origin, usage, here, today, ruleRun, quietUntil });
        return sendJson(res, 200, tripView(kind));
      }
      if (url.pathname === '/api/decision') {
        const result = decide(body);
        return sendJson(res, result.status, result.body);
      }
      if (url.pathname === '/api/plan/change') {
        try {
          changePlan(body);
        } catch (err) {
          if (err.code === 'APPROVAL_REQUIRED') return sendJson(res, 403, { ok: false, text: err.message });
          if (err.code === 'NO_PROPOSAL') return sendJson(res, 404, { ok: false, text: err.message });
          throw err;
        }
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname === '/api/settings') {
        const result = saveWalkTime(body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
    }
    return send(res, 404, 'text/plain; charset=utf-8', '없는 주소입니다.');
  } catch {
    // 오류 내용에 주소나 키가 섞이지 않도록 자세한 내용은 보내지 않는다.
    return sendJson(res, 500, { message: { kind: 'error', text: '서버에서 문제가 생겼습니다. 다시 시도해 주세요.' } });
  }
});

// node server.js 로 켰을 때만 연다. 시험에서는 server 를 가져가 임시 번호로 연다.
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`아침 버스 안내: http://${HOST}:${PORT} (끄려면 Ctrl+C)`);
    if (deps.phone) {
      console.log('휴대폰에서 열기 켜짐: trycloudflare.com 터널 주소로 온 요청도 받습니다.');
      console.log(`접속 번호: ${deps.gate.code}  (휴대폰에서 처음 열 때 넣습니다. 서버를 다시 켜면 바뀝니다. 다른 사람에게 알려 주지 마세요)`);
      console.log(`터널 켜기(다른 터미널 창): cloudflared tunnel --url http://${HOST}:${PORT}`);
      console.log('쓰지 않을 때는 터널을 끄세요(Ctrl+C).');
    }
  });
}

module.exports = { server, state, deps, HOST, syncAgent, resetTrip, activeCriteria };
