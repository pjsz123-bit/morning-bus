'use strict';
// 화면을 보여 주는 서버. 내 컴퓨터(127.0.0.1)에서만 열린다.
// 실행: node server.js  →  브라우저에서 http://127.0.0.1:3000

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const plan = require('./lib/plan');
const live = require('./lib/live');
const agent = require('./lib/agent');
const ai = require('./lib/ai');
const approval = require('./lib/approval');
const home = require('./lib/home');
const homeAgent = require('./lib/home-agent');
const odsay = require('./lib/odsay');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROUTE_FILE = path.join(__dirname, 'data', 'private', 'my-route.json');
const FOUND_FILE = path.join(__dirname, 'data', 'private', 'found.json');
const REPLAY_FILE = path.join(__dirname, 'data', 'replay.json');
const REPLAY_HOME_FILE = path.join(__dirname, 'data', 'replay-home.json');

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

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
const replayHome = JSON.parse(fs.readFileSync(REPLAY_HOME_FILE, 'utf8')); // 집으로 모드의 가상 자료

const state = {
  replayIndex: 0,
  replayPlan: null,
  livePlan: null,
  liveFetch: null, // { at, result }
  // 모드마다 Agent 실행은 하나만 기억한다. (home: 집으로 실시간, home-replay: 집으로 재생)
  agent: { replay: null, live: null, home: null, 'home-replay': null },
  liveAgentHistory: [], // 실시간 등교 모드에서 Agent가 돈 버스와 시각 [{ routeNo, busAtMin, atMs }]
  liveAgentHold: null, // Agent를 다시 돌리지 않은 이유 ('same' | 'cooldown')
  home: { live: newHomeState(), replay: newHomeState() },
};

// 집으로 모드의 상태. 위치는 여기(메모리)에만 두고 파일이나 기록에 남기지 않는다.
function newHomeState() {
  return {
    index: 0, // 재생에서 몇 번째 상황인지
    plan: null, // 지금 계획 { route, setAtMin }
    shown: null, // 화면에 보여 줄 남은 시간과 길 { minutes, route }
    lastPoint: null, // 지난번에 길을 찾은 곳
    searches: 0,
    skippedM: null, // 300m를 넘지 않아 다시 찾지 않았을 때 움직인 거리
    waitText: null, // 방금 길찾기를 불러서 쉬는 중일 때의 안내
    nightDropped: 0, // 심야 시간이 아니라서 뺀 심야버스 길의 수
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
  homeFile: path.join(__dirname, 'data', 'private', 'home.json'),
  now: () => Date.now(),
};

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

// 제안이 끝난 실행을 찾는다. 번호가 다르거나 아직 도는 중이면 null.
function findRun(body) {
  const run = state.agent[modeOf(body)];
  return run && run.status === 'done' && run.proposal && body && run.id === body.proposalId ? run : null;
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
  return { status: 200, body: { ok: true } };
}

// ── 집으로 모드 ──

const homeMode = (kind) => (kind === 'live' ? 'home' : 'home-replay');

// 새 위치(point)가 왔을 때 할 일. 실시간과 재생이 같은 코드를 쓴다.
//   300m 넘게 움직였을 때만 search()로 길을 다시 찾고, 지금 계획보다 3분 이상 빠른 후보가 있으면 Agent를 시작한다.
async function homeAdvance(kind, point, nowMin, search) {
  const st = state.home[kind];
  const mode = homeMode(kind);
  st.skippedM = null;
  st.waitText = null;
  if (!home.movedEnough(st.lastPoint, point)) {
    st.skippedM = Math.round(home.movedMeters(st.lastPoint, point));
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
      st.waitText = text;
      return;
    }
    if (kindOf === 'near') {
      // 오류가 아니라 집 근처에 온 것이다.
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

  // 심야 시간(밤 11시~새벽 4시)이 아니면 심야버스가 든 길을 뺀다. 실시간의 nowMin은 1970년부터의 분이라 한국 시간으로 바꾼다.
  const hour = Math.floor((((kind === 'live' ? nowMin + 9 * 60 : nowMin) % 1440) + 1440) % 1440 / 60);
  const night = home.withoutNightBuses(found.routes, hour);
  found = { ...found, routes: night.routes };
  Object.assign(st, { message: null, lastPoint: point, searches: st.searches + 1, source: found.source, usage: found.usage || null, nightDropped: night.dropped });
  if (found.routes.length === 0) {
    st.message = { kind: 'error', text: '지금 다니는 대중교통 길을 찾지 못했습니다.' };
    return;
  }
  const fastest = found.routes[0];
  if (!st.plan) {
    // 처음 계획: 가장 빨리 가는 길
    st.plan = { route: fastest, setAtMin: nowMin };
    st.shown = { minutes: fastest.totalMin, route: fastest };
    state.agent[mode] = null;
    return;
  }
  const found3 = home.candidates(st.plan, found.routes, nowMin);
  st.shown = { minutes: found3.current.minutes, route: found3.current.route };
  if (found3.list.length === 0) state.agent[mode] = null; // 3분 이상 빠른 길이 없으면 Agent는 시작하지 않는다
  else startHomeAgent(kind, found3, nowMin);
}

function startHomeAgent(kind, { current, list }, nowMin) {
  const st = state.home[kind];
  const mode = homeMode(kind);
  const run = {
    id: crypto.randomUUID(), kind: 'home', mode, status: 'running', steps: [], proposal: null, keep: null, failure: null, decision: null, totalMs: null,
    candidates: list.map((c) => ({ id: c.id, ...home.summary(c.route), gainMin: c.gainMin })),
    from: home.summary(current.route, current.minutes), // 기록에는 노선, 시간, 환승, 걷는 거리만 남긴다
    to: null,
    apply: () => {
      const route = run.proposal.candidate.route;
      st.plan = { route, setAtMin: nowMin };
      st.shown = { minutes: route.totalMin, route };
    },
  };
  state.agent[mode] = run;
  homeAgent.run({ current, list, mode }, {
    askAi: deps.askAi,
    logFile: path.join(deps.outputDir, 'agent.jsonl'),
    timeoutMs: deps.agentTimeoutMs,
    runId: run.id,
  }).then((result) => {
    run.proposal = result.proposal;
    run.keep = result.keep;
    run.failure = result.failure;
    run.totalMs = result.totalMs;
    if (result.proposal) run.to = home.summary(result.proposal.candidate.route);
  }, () => {
    run.failure = 'Agent를 실행하지 못했습니다';
  }).finally(() => {
    run.status = 'done';
  });
}

function presentHomeAgent(run) {
  const p = run.proposal;
  return {
    id: run.id,
    kind: 'home',
    status: run.status,
    candidates: run.candidates,
    failure: run.failure,
    decision: run.decision,
    seconds: run.totalMs === null ? null : Math.round(run.totalMs / 100) / 10,
    keep: run.keep,
    proposal: p && { byAi: p.byAi, id: p.id, ...home.summary(p.candidate.route), gainMin: p.candidate.gainMin, reason: p.reason, rejected: p.rejected },
  };
}

function homeView(kind) {
  const st = state.home[kind];
  const mode = homeMode(kind);
  const out = { mode, notes: [] };
  if (kind === 'replay') {
    const frame = replayHome.frames[st.index];
    out.context = `${st.index + 1}/${replayHome.frames.length} · ${frame.title} · 지금 ${plan.clock(plan.toMin(frame.now))}`;
    out.isLast = st.index === replayHome.frames.length - 1;
  } else {
    out.context = '지금 위치 → 집 · 300m 넘게 움직이면 다시 찾습니다';
    out.hasHome = home.validPoint(readJson(deps.homeFile));
    out.refreshMs = REFRESH_MS;
  }
  if (st.shown) {
    out.headline = home.headline(st.shown.minutes, st.shown.route);
    out.estimate = `예상 시간입니다 · 환승 ${st.shown.route.transfers}번 · 걷기 ${st.shown.route.walkM}m`;
    out.legs = home.legLines(st.shown.route);
  }
  if (st.message) out.message = st.message;
  if (st.skippedM !== null) out.notes.push(`지난번에 길을 찾은 곳에서 ${st.skippedM}m 움직였습니다. ${home.MOVE_M}m를 넘지 않아 다시 찾지 않았습니다.`);
  if (st.waitText) out.notes.push(`300m 넘게 움직였지만 ${st.waitText} (길찾기 사이에 3분을 쉽니다)`);
  if (st.nightDropped > 0) out.notes.push(`심야버스 길 ${st.nightDropped}개는 뺐습니다`);
  if (st.source === 'cache') out.notes.push('같은 곳에서 찾은 적이 있어 저장해 둔 결과를 썼습니다.');
  if (st.source === 'sample') out.notes.push('만드는 동안 쓰는 저장된 응답입니다. 지금 위치에서 찾은 길이 아닙니다.');
  if (kind === 'live' && st.usage) out.notes.push(`오늘 길찾기 ${st.usage.count}/${st.usage.limit}번 사용`);
  const run = state.agent[mode];
  if (run) out.agent = presentHomeAgent(run);
  return out;
}

// 재생: 지금 상황(frame)의 가상 위치와 가상 길로 한 걸음 나아간다.
function replayHomeStep() {
  const st = state.home.replay;
  const frame = replayHome.frames[st.index];
  return homeAdvance('replay', frame.position, plan.toMin(frame.now), async () => ({
    routes: odsay.parseRoutes({ result: { path: frame.paths } }),
    source: 'replay',
  }));
}

function resetHome(kind) {
  state.home[kind] = newHomeState();
  state.agent[homeMode(kind)] = null;
}

// 실시간: 브라우저가 보낸 지금 위치를 받는다. 위치는 메모리에만 두고 기록하지 않는다.
async function homePosition(body) {
  const point = { lat: body && body.lat, lng: body && body.lng };
  if (!home.validPoint(point)) return { status: 400, body: { ok: false, text: '위치 값이 올바르지 않습니다.' } };
  const homePoint = readJson(deps.homeFile);
  if (!home.validPoint(homePoint)) return { status: 200, body: homeView('live') };
  const st = state.home.live;
  // 동시에 여러 번 와도 길찾기는 한 번만 한다.
  if (!st.busy) {
    st.busy = homeAdvance('live', point, deps.now() / 60000, () => deps.searchRoutes({ from: point, to: { lat: homePoint.lat, lng: homePoint.lng } }))
      .finally(() => { st.busy = null; });
  }
  await st.busy;
  return { status: 200, body: homeView('live') };
}

// "지금 위치를 집으로 저장": data/private/ 에만 저장한다.
function saveHome(body) {
  const point = { lat: body && body.lat, lng: body && body.lng };
  if (!home.validPoint(point)) return { status: 400, body: { ok: false, text: '위치 값이 올바르지 않습니다.' } };
  fs.mkdirSync(path.dirname(deps.homeFile), { recursive: true });
  fs.writeFileSync(deps.homeFile, JSON.stringify(point, null, 2) + '\n');
  resetHome('live');
  return { status: 200, body: { ok: true } };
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

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'",
  });
  res.end(body);
}
const sendJson = (res, status, data) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(data));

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

const server = http.createServer(async (req, res) => {
  try {
    // 다른 사이트가 이 서버를 몰래 부르지 못하게, 주소가 내 컴퓨터일 때만 답한다.
    const host = req.headers.host || '';
    const port = server.address().port;
    if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) return send(res, 403, 'text/plain; charset=utf-8', '허용되지 않은 주소입니다.');
    const url = new URL(req.url, `http://${HOST}:${port}`);

    if (req.method === 'GET' && FILES[url.pathname]) {
      const [name, type] = FILES[url.pathname];
      return send(res, 200, type, fs.readFileSync(path.join(PUBLIC_DIR, name)));
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return sendJson(res, 200, url.searchParams.get('mode') === 'live' ? await liveView() : replayView());
    }
    if (req.method === 'GET' && url.pathname === '/api/home/state') {
      if (url.searchParams.get('mode') === 'home') return sendJson(res, 200, homeView('live'));
      if (state.home.replay.searches === 0 && !state.home.replay.message) await replayHomeStep(); // 첫 상황
      return sendJson(res, 200, homeView('replay'));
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
      if (url.pathname === '/api/home/replay/next') {
        const index = (state.home.replay.index + 1) % replayHome.frames.length;
        if (index === 0) resetHome('replay'); // 처음부터 다시
        state.home.replay.index = index;
        await replayHomeStep();
        return sendJson(res, 200, homeView('replay'));
      }
      if (url.pathname === '/api/home/position') {
        const result = await homePosition(body);
        return sendJson(res, result.status, result.body);
      }
      if (url.pathname === '/api/home/save') {
        const result = saveHome(body);
        return sendJson(res, result.status, result.body);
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
  });
}

module.exports = { server, state, deps, HOST, syncAgent, resetHome };
