'use strict';
// 화면. 서버가 계산한 결과를 보여 주기만 한다. 글은 모두 textContent로 넣는다.

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30000;
const AGENT_POLL_MS = 1000; // Agent가 도는 동안 진행 상황을 다시 물어보는 간격

let screen = 'trip'; // 'trip'(목적지까지 가는 길) | 'school'(학교, 9시까지)
let mode = 'replay'; // 'live'(실시간) | 'replay'(재생)
let searchTarget = 'dest'; // 'dest'(목적지 검색) | 'origin'(출발 위치 직접 고르기)
let tripView = null; // 서버가 마지막으로 보낸 길 화면
let finding = false; // 길을 찾는 중
let searching = false; // 검색하는 중
let timer = null;
let pollTimer = null;
let loadId = 0;
let proposalId = null;
let deciding = false; // 승인/거절을 보내는 중에는 버튼을 잠근다
let locationError = ''; // 위치를 못 얻은 이유
let saveArmed = false; // 집 위치를 덮어쓰기 전에 한 번 더 누르게 한다
let lastFix = null; // 마지막으로 얻은 내 위치 { lat, lng, accuracy(오차 m), at }. 화면에만 두고 저장하지 않는다
let phase = ''; // 지금 기다리는 것: 'locate'(브라우저 위치) | 'server'(서버의 답)
let watchdog = null; // 로딩이 20초를 넘는지 보는 시계
let stuck = false; // 20초를 넘겼다
let stuckWhy = ''; // 20초를 넘긴 그때 무엇을 기다리고 있었는지
let noteOpen = false; // "직접 쓰기"를 눌러 사정을 적는 칸이 열려 있다
let timeOpen = false; // "시각 고르기"를 눌러 시각을 넣는 칸이 열려 있다
let critAskId = null; // 승인/거절할 수 있는 "오늘 기준" 제안의 번호
let focusKind = ''; // 마지막으로 누른 바로가기 칩의 종류 (한 길이 여러 종류일 때, [이 길로 가기]가 어느 기준이 될지 정한다)

const LOADING_MAX_MS = 20000; // 어떤 경우에도 로딩은 이보다 길지 않게
const LOCATE_MAX_MS = 12000; // 브라우저 위치를 기다리는 시간 (위치 허용 창이 떠 있는 동안도 센다)
const FIX_FRESH_MS = 60000; // 이 안에 얻은 위치가 있으면 새로 묻지 않는다
const FIX_USABLE_MS = 10 * 60 * 1000; // 새 위치를 못 얻으면 이 안의 위치를 대신 쓴다

const tripMode = () => (mode === 'live' ? 'trip' : 'trip-replay');
const agentMode = () => (screen === 'school' ? mode : tripMode());

function setText(el, text) {
  el.textContent = text || '';
  el.hidden = !text;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ── 그리기 도구: 아이콘, 요약 막대, 시간 ──

const SVG_NS = 'http://www.w3.org/2000/svg';
// 탈것 아이콘. 24x24 칸에 직접 그린 모양이다. line: true 는 선으로 그린다.
const ICON_SHAPES = {
  bus: [{ d: 'M6 3h12a3 3 0 0 1 3 3v10a2 2 0 0 1-2 2v2a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H8v1a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-2a2 2 0 0 1-2-2V6a3 3 0 0 1 3-3z M5.5 6.5v5h13v-5z M7.5 13.5a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5z M16.5 13.5a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5z' }],
  subway: [{ d: 'M8 2h8a4 4 0 0 1 4 4v9a3 3 0 0 1-3 3l2 3h-2.2l-1.4-2H8.6l-1.4 2H5l2-3a3 3 0 0 1-3-3V6a4 4 0 0 1 4-4z M6.5 6.5v4h4.5v-4z M13 6.5v4h4.5v-4z M8 13a1.25 1.25 0 1 0 0 2.5A1.25 1.25 0 0 0 8 13z M16 13a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5z' }],
  train: [{ d: 'M3 6h9c5 0 9 4 9 8v1a2 2 0 0 1-2 2H3z M13 8.5V12h5.2c-.8-1.8-2.6-3.2-5.2-3.5z M5 8.5V12h2.5V8.5z M9 8.5V12h2.5V8.5z' }, { d: 'M2 19.5h20V21H2z' }],
  walk: [{ d: 'M13.5 2.6a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8z' }, { d: 'M12.5 8.5l-2 5 3 3v5M10.5 13.5L8 21M12.5 9l3 3h3M12 8.8l-3.5 1.4v3', line: true }],
  other: [{ d: 'M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10z' }],
};
ICON_SHAPES.expressbus = ICON_SHAPES.bus;
ICON_SHAPES.intercitybus = ICON_SHAPES.bus;
const cssType = (type) => (ICON_SHAPES[type] ? type : 'other');

function svgIcon(type) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const shape of ICON_SHAPES[cssType(type)]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', shape.d);
    if (shape.line) {
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
    } else {
      path.setAttribute('fill', 'currentColor');
      path.setAttribute('fill-rule', 'evenodd');
    }
    svg.append(path);
  }
  return svg;
}

// 색 바탕 위의 아이콘. label 은 화면 낭독기가 읽을 이름이다.
function icon(type, label, small) {
  const box = el('span', `icon ${cssType(type)}${small ? ' small' : ''}`);
  box.append(svgIcon(type));
  if (label) {
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', label);
  }
  return box;
}

// "1시간 50분" → 110, "37분" → 37
function minutesOf(text) {
  const h = /(\d+)시간/.exec(text || '');
  const m = /(\d+)분/.exec(text || '');
  return (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
}
// "22:55 도착 예상" → 1375 (없으면 null)
function clockMin(text) {
  const m = /(\d{1,2}):(\d{2})/.exec(text || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
const clockText = (min) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440; // 자정을 넘으면 0시부터
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};

// 서버가 보낸 구간 한 줄을 그리기 좋게 나눈다. detail 은 "타는 곳 → 내리는 곳 · 5정거장" 또는 "258m" 이다.
function parseLeg(leg) {
  const bits = String(leg.detail || '').split(' · ').filter(Boolean);
  const where = bits.find((b) => b.includes(' → '));
  const cut = where ? where.indexOf(' → ') : -1;
  return {
    type: leg.type, name: leg.badge, title: leg.title, time: leg.time, min: minutesOf(leg.time),
    from: where ? where.slice(0, cut) : '', to: where ? where.slice(cut + 3) : '',
    rest: bits.filter((b) => b !== where).join(' · '),
    flag: leg.flag || '', // "막차가 끊겼을 수 있음"
  };
}

// 노선 이름으로 탈것을 어림한다. 구간 자료가 없는 후보 길의 막대 색에만 쓴다.
function typeOfLine(line) {
  if (line === '걸어서') return 'walk';
  if (/호선|지하철|전철|경전철/.test(line)) return 'subway';
  if (/KTX|SRT|ITX|무궁화|새마을|누리로|기차|열차/.test(line)) return 'train';
  if (/고속|시외/.test(line)) return 'expressbus';
  return 'bus';
}

// 요약 막대. parts: [{ type, min, name }]. exact 가 아니면(어림) 시간을 적지 않는다.
function fillBar(bar, parts, exact) {
  const total = parts.reduce((sum, part) => sum + Math.max(part.min, 0), 0) || 1;
  bar.replaceChildren(...parts.map((part) => {
    const share = Math.max(part.min, 0) / total;
    const seg = el('span', `bar-part ${cssType(part.type)}`);
    seg.style.flexGrow = String(Math.max(share, 0.02)); // 아주 짧은 구간도 보이게
    if (share >= 0.1) seg.append(svgIcon(part.type));
    if (exact && share >= 0.2) seg.append(part.time || `${part.min}분`); // 충분히 긴 구간에만 시간을 적는다
    return seg;
  }));
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', exact
    ? `구간별 시간: ${parts.map((part) => `${part.name} ${part.min}분`).join(', ')}`
    : `탈것 순서: ${parts.map((part) => part.name).join(', ')}`);
}

// 세로 노선도의 한 줄: [시각] [점과 선] [내용]
function tlRow(className, time, body, dot) {
  const li = el('li', className);
  const rail = el('span', 'tl-rail');
  if (dot) rail.append(el('i'));
  li.append(el('span', 'tl-time', time || ''), rail, body);
  return li;
}

// 구간들을 세로 노선도로. startMin 이 없으면 시각을 적지 않는다.
function timelineRows(legs, startName, startMin, endName, endClock) {
  let at = startMin;
  const now = () => (at === null ? '' : clockText(at));
  const rows = [tlRow('tl-end start', now(), el('span', 'tl-name', startName), true)];
  let joined = ''; // 마지막 탈것이 도착하는 곳에서 바로 내리면, 같은 이름을 두 번 적지 않고 도착 점에 선을 잇는다
  for (const leg of legs) {
    const type = cssType(leg.type);
    if (leg.type === 'walk') {
      const body = el('span', 'tl-body');
      body.append(icon('walk', '', true), [leg.title, leg.rest, leg.time].filter(Boolean).join(' · '));
      rows.push(tlRow('tl-walk', '', body, false));
      if (at !== null) at += leg.min;
      continue;
    }
    if (leg.from) rows.push(tlRow(`tl-stop from ${type}`, now(), el('span', 'tl-name', leg.from), true));
    const body = el('span', 'tl-body');
    const text = el('span', 'tl-text');
    text.append(el('span', 'tl-title', leg.title), el('span', 'tl-sub', [leg.rest, leg.time].filter(Boolean).join(' · ')));
    if (leg.flag) text.append(el('span', 'tl-flag', leg.flag));
    body.append(icon(leg.type, leg.name), text);
    rows.push(tlRow(`tl-ride ${type}`, '', body, false));
    if (at !== null) at += leg.min;
    if (leg === legs[legs.length - 1] && leg.to === endName) joined = type;
    else if (leg.to) rows.push(tlRow(`tl-stop to ${type}`, now(), el('span', 'tl-name', leg.to), true));
  }
  rows.push(tlRow(`tl-end finish${joined ? ` joined ${joined}` : ''}`, endClock, el('span', 'tl-name', endName), true));
  return rows;
}

// 빨라지는 시간을 글로: 7 → "7분 빠름", 0 → "시간 같음", -3 → "3분 느림" (기준에 맞으면 느린 길도 후보가 된다)
const gainText = (g) => (g > 0 ? `${g}분 빠름` : g === 0 ? '시간 같음' : `${-g}분 느림`);

// Agent 카드의 견주기 한 줄. row: { tag, label, parts, exact, minutes, time, meta, gain, pick }
function compareRow(row, longest) {
  const box = el('div', `cmp${row.pick ? ' pick' : ''}`);
  const head = el('div', 'cmp-head');
  head.append(el('span', 'cmp-tag', row.tag));
  if (row.gain) head.append(el('span', 'gain', row.gain));
  box.append(head, el('p', 'cmp-label', row.label));
  if (row.parts) {
    const bar = el('div', 'bar');
    fillBar(bar, row.parts, row.exact);
    bar.style.width = `${Math.max(25, Math.round((row.minutes / longest) * 100))}%`; // 막대 길이가 걸리는 시간이다
    box.append(bar);
  }
  const meta = el('p', 'cmp-meta');
  if (row.time) meta.append(el('b', '', row.time));
  meta.append(el('span', '', row.meta));
  box.append(meta);
  return box;
}

async function request(url, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  // 서버가 답하지 않아도 20초 뒤에는 그만 기다린다.
  const stop = new AbortController();
  const timeout = setTimeout(() => stop.abort(), LOADING_MAX_MS);
  try {
    let res;
    try {
      // credentials: 로그인 쿠키를 함께 보낸다. redirect 'manual': 이 서버는 다른 주소로 넘기지 않는다. 넘겨졌다면 터널 앞의 로그인 화면으로 보내진 것이다.
      res = await fetch(url, { ...options, credentials: 'same-origin', redirect: 'manual', signal: stop.signal });
    } catch (err) {
      throw fail(Net.classify({ threw: true, aborted: Boolean(err && err.name === 'AbortError') }));
    }
    const failure = Net.classify({ type: res.type, status: res.status, contentType: res.headers.get('content-type') });
    if (failure) throw fail(failure);
    lastFail = null;
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

// 요청이 왜 실패했는지 화면에 한 줄로 남긴다(원인을 찾는 용도). 주소는 적지 않는다.
// 접속 번호를 다시 넣어야 하는 경우와 서버가 꺼진 경우를 구분한다. 가르는 일은 net.js 가 한다.
let lastFail = null; // { kind: 'login' | 'server', why }
function fail(failure) {
  lastFail = failure;
  if (failure.kind === 'login') { // 번호를 다시 넣어야 하면 혼자서 계속 다시 부르지 않는다.
    clearInterval(timer);
    clearTimeout(pollTimer);
    if (failure.go) window.location.replace('/'); // 401: 번호 입력 화면으로 보낸다 (쿠키가 없으면 서버가 어느 주소에서든 번호 입력 화면을 준다)
  }
  return new Error(failure.why);
}
const offline = () => Net.message(lastFail);
const showReload = (message) => { $('btn-reload').hidden = !(message && message.reload); };

// ── 화면과 모드 바꾸기 ──

function start(nextScreen, nextMode) {
  screen = nextScreen;
  mode = nextMode;
  searchTarget = 'dest';
  finding = false;
  locationError = '';
  saveArmed = false;
  stuck = false;
  phase = '';
  clearTimeout(watchdog);
  watchdog = null;
  $('btn-retry').hidden = true;
  $('btn-reload').hidden = true;
  clearInterval(timer);
  clearTimeout(pollTimer);
  $('btn-live').setAttribute('aria-pressed', String(mode === 'live'));
  $('btn-replay').setAttribute('aria-pressed', String(mode === 'replay'));
  $('badge').hidden = mode !== 'replay'; // 재생 모드에서는 항상 표시
  $('screen-trip').hidden = screen !== 'trip';
  if (screen !== 'trip') renderMap(null); // 학교 화면에는 지도가 없다
  $('screen-school').hidden = screen !== 'school';
  $('btn-next').hidden = true;
  $('btn-save-home').hidden = true;
  $('q').value = '';
  renderAgentCard(null);
  setText($('message'), '');
  setText($('detail'), '');
  setText($('foot'), '');
  $('notes').replaceChildren();
  timer = mode === 'live' ? setInterval(screen === 'school' ? loadSchool : sendPosition, REFRESH_MS) : null;
  if (screen === 'school') loadSchool();
  else loadTrip().then(sendPosition);
}

// ── 승인 / 거절 (길과 학교가 같이 쓴다) ──

// card: { title, compare: [견줄 줄], reason, note, details: [글], canDecide, id, approveText, rejectText, result, running }
function renderAgentCard(card) {
  $('agent').hidden = !card;
  proposalId = null;
  if (!card) return;
  $('agent-title').textContent = card.title;
  const rows = card.compare || [];
  const longest = Math.max(1, ...rows.map((row) => row.minutes || 0));
  $('agent-compare').replaceChildren(...rows.map((row) => compareRow(row, longest)));
  setText($('agent-reason'), card.reason);
  setText($('agent-note'), card.note);
  $('agent-buttons').hidden = !card.canDecide;
  $('btn-approve').textContent = card.approveText;
  $('btn-reject').textContent = card.rejectText;
  $('btn-approve').disabled = deciding;
  $('btn-reject').disabled = deciding;
  if (card.canDecide) proposalId = card.id;
  setText($('agent-result'), card.result);
  $('agent-details').replaceChildren(...card.details.map((text) => el('li', '', text)));
  if (card.running) pollTimer = setTimeout(screen === 'school' ? loadSchool : loadTrip, AGENT_POLL_MS);
}

async function decide(decision) {
  if (deciding || !proposalId) return; // 여러 번 눌러도 한 번만 보낸다
  deciding = true;
  $('btn-approve').disabled = true;
  $('btn-reject').disabled = true;
  try {
    await request('/api/decision', { mode: agentMode(), proposalId, decision });
  } catch {
    // 보내지 못하면 다시 불러올 때 버튼이 그대로 나온다.
  }
  deciding = false;
  if (screen === 'school') loadSchool();
  else loadTrip();
}

// ── 목적지까지 가는 길 ──

async function loadTrip() {
  const id = ++loadId;
  let view;
  try {
    view = await request(`/api/trip/state?mode=${tripMode()}`);
  } catch {
    view = { mode: tripMode(), shortcuts: { home: false, recent: [] }, origin: { manual: false }, notes: [], foot: [], message: offline() };
  }
  if (id === loadId && screen === 'trip') renderTrip(view);
}

// 서버에 보내고, 돌아온 화면을 그린다. 더 나중에 누른 것이 있으면 버린다.
async function tripPost(url, body) {
  const id = ++loadId;
  const wasMode = mode;
  try {
    const view = await request(url, { mode: tripMode(), ...body });
    if (id === loadId && screen === 'trip' && wasMode === mode && view && view.mode) renderTrip(view);
    else if (id === loadId && screen === 'trip' && wasMode === mode) await loadTrip();
  } catch {
    if (id === loadId) await loadTrip();
  }
}

const LOCATION_ERRORS = {
  1: '위치를 쓸 수 있게 허락되지 않았습니다. 주소창 왼쪽의 아이콘을 눌러 이 사이트의 위치를 "허용"으로 바꾸거나, "출발 위치 직접 고르기"를 써 주세요.',
  2: '지금은 위치를 찾지 못했습니다. 30초 뒤에 다시 시도합니다. "출발 위치 직접 고르기"를 쓸 수도 있습니다.',
  3: '위치를 찾는 데 너무 오래 걸렸습니다. 30초 뒤에 다시 시도합니다.',
};

// 지금 위치를 얻는다. { lat, lng } 또는 { error: 쉬운 말로 된 이유 }
//   1분 안에 얻은 위치가 있으면 브라우저에 다시 묻지 않고 그것을 쓴다.
//   브라우저가 12초 안에 답하지 않거나 실패하면, 10분 안에 얻어 둔 위치가 있을 때 그것을 쓴다.
function locate() {
  const age = lastFix ? Date.now() - lastFix.at : Infinity;
  const fix = () => ({ lat: lastFix.lat, lng: lastFix.lng, accuracy: lastFix.accuracy });
  if (age <= FIX_FRESH_MS) return Promise.resolve(fix());
  const fallback = (error) => (age <= FIX_USABLE_MS ? fix() : { error });
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve(fallback('이 브라우저에서는 위치 기능을 쓸 수 없습니다. "출발 위치 직접 고르기"를 써 주세요.'));
      return;
    }
    const late = setTimeout(() => resolve(fallback('브라우저가 지금 위치를 알려 주지 않았습니다. 위치 허용 창이 떠 있는지 확인하거나 "출발 위치 직접 고르기"를 써 주세요.')), LOCATE_MAX_MS);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        clearTimeout(late);
        lastFix = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, at: Date.now() };
        resolve(fix());
      },
      (err) => {
        clearTimeout(late);
        resolve(fallback(LOCATION_ERRORS[err.code] || '위치를 알 수 없습니다.'));
      },
      { enableHighAccuracy: true, timeout: LOCATE_MAX_MS - 1000, maximumAge: 20000 },
    );
  });
}

// 지금 위치를 서버에 보낸다. 다시 찾을지(움직인 거리와 위치 오차)는 서버가 정한다. 목적지가 없거나 출발 위치를 직접 골랐으면 보내지 않는다.
async function sendPosition() {
  const ready = () => screen === 'trip' && mode === 'live' && tripView && tripView.dest && !(tripView.origin && tripView.origin.manual);
  if (!ready()) return;
  if (!tripView.card) {
    finding = true;
    renderTrip(tripView);
  }
  phase = 'locate';
  const point = await locate();
  if (!ready()) return;
  finding = false;
  if (point.error) {
    phase = '';
    locationError = point.error;
    renderTrip(tripView);
    return;
  }
  locationError = '';
  phase = 'server';
  await tripPost('/api/trip/position', point);
  phase = '';
}

// "다시 시도": 로딩을 처음부터 다시 센다. 출발 위치를 직접 골랐으면 서버가 그곳에서 다시 찾는다.
async function retry() {
  stuck = false;
  locationError = '';
  clearTimeout(watchdog);
  watchdog = null;
  if (!tripView) return;
  if (tripView.origin && tripView.origin.manual) {
    phase = 'server';
    renderTrip({ ...tripView, message: null });
    await tripPost('/api/trip/retry', {});
    phase = '';
    return;
  }
  renderTrip({ ...tripView, message: null });
  await sendPosition();
}

async function search() {
  if (searching) return;
  let q = $('q').value.trim();
  if (!q && mode === 'replay' && tripView && tripView.searchHint) {
    q = tripView.searchHint; // 재생에서는 빈칸으로 눌러도 가상 검색어로 찾는다
    $('q').value = q;
  }
  searching = true;
  $('btn-search').disabled = true;
  $('btn-search').textContent = '찾는 중';
  await tripPost('/api/trip/search', { q, target: searchTarget });
  searching = false;
  $('btn-search').disabled = false;
  $('btn-search').textContent = '검색';
}

async function choose(url, body) {
  finding = true;
  searchTarget = 'dest';
  locationError = '';
  $('q').value = '';
  if (tripView) renderTrip({ ...tripView, results: null, searchMessage: null, dest: tripView.dest || ' ', card: null, message: null, agent: null });
  await tripPost(url, body);
  finding = false;
  if (tripView) renderTrip(tripView);
  sendPosition();
}

// "지금 위치를 집으로 저장". 이미 집이 있으면 한 번 더 눌러야 바뀐다.
async function saveHome() {
  const hasHome = Boolean(tripView && tripView.shortcuts && tripView.shortcuts.home);
  if (hasHome && !saveArmed) {
    saveArmed = true;
    $('btn-save-home').textContent = '한 번 더 누르면 지금 위치가 집이 됩니다';
    return;
  }
  saveArmed = false;
  const point = await locate();
  if (point.error) {
    locationError = point.error;
    if (tripView) renderTrip(tripView);
    return;
  }
  locationError = '';
  await tripPost('/api/trip/home', point);
}

function chip(text, small, onClick) {
  const b = el('button', 'chip', text);
  b.type = 'button';
  if (small) {
    b.append(' ');
    b.append(el('small', '', small));
  }
  b.addEventListener('click', onClick);
  return b;
}

// 서버가 보낸 길 카드를 화면에 그릴 조각으로 나눈다.
//   headline "가상역까지 1시간 50분" → place, time / summary "버스 7번 · 환승 0번 · 걷기 258m" → label, facts
function tripParts(view) {
  const card = view.card;
  const cut = card.headline.lastIndexOf('까지 ');
  const summary = String(card.summary || '').split(' · ');
  const legs = card.legs.map(parseLeg);
  return {
    place: cut < 0 ? view.dest : card.headline.slice(0, cut),
    time: cut < 0 ? card.headline : card.headline.slice(cut + 3),
    label: summary.slice(0, -2).join(' · '),
    facts: [...summary.slice(-2), ...(card.fare ? [card.fare] : [])], // 환승, 걷기, (있으면) 요금
    legs,
    bar: legs.map((leg) => ({ type: leg.type, min: leg.min, time: leg.time, name: leg.type === 'walk' ? leg.name : leg.title })),
  };
}

// "지금 길"과 후보 길을 위아래로 견줄 줄들. 후보는 구간 자료가 없어서 막대에 탈것 순서만 그린다.
function tripCompare(view, candidates, proposed) {
  if (!view.card || candidates.length === 0) return [];
  const now = tripParts(view);
  const rows = [{ tag: '지금 길', label: now.label, parts: now.bar, exact: true, minutes: minutesOf(now.time), time: now.time, meta: now.facts.join(' · ') }];
  candidates.forEach((c, i) => rows.push({
    tag: proposed ? '제안하는 길' : `후보 ${i + 1}`,
    label: c.label,
    parts: c.label.split(' → ').map((line) => ({ type: typeOfLine(line), min: 1, name: line })),
    exact: false,
    minutes: c.minutes,
    time: c.time,
    meta: [`환승 ${c.transfers}번`, `걷기 ${c.walkM}m`, c.fare, c.fareDiff && c.fareDiff !== '요금 같음' ? `(${c.fareDiff})` : ''].filter(Boolean).join(' · ').replace(' · (', ' ('),
    gain: gainText(c.gainMin),
    pick: proposed,
  }));
  return rows;
}

function tripAgentCard(a, view) {
  if (!a) return null;
  const running = a.status === 'running';
  const p = a.proposal;
  const keep = a.keep;
  // 승인한 뒤에는 화면의 길이 이미 바뀐 길이라서 견주지 않는다.
  const compare = a.decision === 'approved' ? [] : tripCompare(view, p ? [p] : a.candidates, Boolean(p));
  const candidates = compare.length > 0 ? [] : a.candidates.map((c) => `${c.label} · ${c.time} 예상 (${gainText(c.gainMin)}) · 환승 ${c.transfers}번 · 걷기 ${c.walkM}m${c.fare ? ` · ${c.fare}` : ''}`);
  const rejected = ((p || keep || {}).rejected || []).map((r) => `"${r.label}"을 고르지 않은 이유: ${r.reason}`);
  const card = { id: a.id, running, compare, canDecide: false, approveText: '이 길로 바꾸기', rejectText: '그대로 가기', reason: '', note: '', result: '', details: [] };
  if (running) {
    card.title = 'Agent가 더 빠른 길을 견주고 있어요…';
    card.details = candidates;
  } else if (p) {
    card.title = p.gainMin > 0 ? `"${p.label}" 길로 바꾸면 ${p.gainMin}분 빨라요` : `"${p.label}" 길이 기준에 더 맞아요 (${gainText(p.gainMin)})`;
    card.reason = p.reason;
    card.note = p.byAi ? '' : `AI 제안 없음 · 코드가 고른 가장 빠른 후보입니다. (${a.failure})`;
    card.details = [...(compare.length > 0 ? [] : [`${p.time} 예상 · 환승 ${p.transfers}번 · 걷기 ${p.walkM}m${p.fare ? ` · ${p.fare}` : ''}`]), ...rejected, `Agent가 걸린 시간 ${a.seconds}초`];
    card.canDecide = !a.decision;
    if (a.decision === 'approved') card.result = '승인했어요. 계획을 이 길로 바꿨습니다.';
    if (a.decision === 'rejected') card.result = '그대로 가기로 했어요. 계획은 바뀌지 않았습니다.';
  } else if (keep) {
    card.title = 'Agent의 의견: 지금 길 그대로 가기';
    card.reason = keep.reason;
    card.details = [...candidates, ...rejected];
  } else {
    card.title = '제안이 없습니다';
    card.reason = a.failure || '';
  }
  return card;
}

function renderTrip(view) {
  clearTimeout(pollTimer);
  tripView = view;
  const live = view.mode === 'trip';
  const manual = Boolean(view.origin && view.origin.manual);
  const picking = searchTarget === 'origin';

  $('q').placeholder = picking ? '출발할 역·정류장 이름' : '어디로 갈까요?';
  $('origin-pick').hidden = !picking;

  // 바로가기: 집, 학교(9시까지), 최근 고른 곳 3개
  const shortcuts = view.shortcuts || { home: false, recent: [] };
  $('shortcuts').hidden = picking;
  $('shortcuts').replaceChildren(
    chip('집', '', () => {
      if (!shortcuts.home) {
        locationError = '';
        renderTrip({ ...view, message: { kind: 'empty', text: '집 위치가 아직 없습니다. 집에 있을 때 아래의 "지금 위치를 집으로 저장"을 눌러 주세요.' } });
        return;
      }
      choose('/api/trip/shortcut', { which: 'home' });
    }),
    chip('학교', '9시까지', () => start('school', mode)),
    ...shortcuts.recent.map((name, index) => chip(name, '', () => choose('/api/trip/shortcut', { which: 'recent', index }))),
  );

  // 출발 위치
  const label = $('origin-label');
  label.replaceChildren();
  if (!live) label.textContent = '출발: 가상 위치';
  else if (manual) label.append(el('span', 'manual', '직접 고른 위치'), ` ${view.origin.name}`);
  else label.textContent = '출발: 지금 위치';
  $('origin').hidden = picking;
  $('btn-origin').hidden = !live;
  $('btn-origin').textContent = manual ? '지금 위치로' : '출발 위치 직접 고르기';

  // 검색 결과
  const sm = view.searchMessage;
  setText($('search-message'), sm && sm.text);
  $('search-message').className = `state${sm && sm.kind === 'error' ? ' error' : ''}`;
  const items = view.results ? view.results.items : [];
  $('results').hidden = items.length === 0;
  $('results').replaceChildren(...items.map((s) => {
    const b = el('button');
    b.type = 'button';
    const text = el('span', 'result-text');
    text.append(el('span', 'name', s.name), el('span', 'where', [s.badge, s.line, s.area].filter(Boolean).join(' · ')));
    b.append(icon(s.type, s.badge), text); // 종류를 색 아이콘으로
    b.addEventListener('click', () => choose('/api/trip/choose', { id: s.id }));
    const li = el('li');
    li.append(b);
    return li;
  }));

  setText($('search-note'), items.length > 0 && view.results.note);

  const r = view.replay;
  setText($('replay-step'), r ? `${r.step} · ${r.title} · 지금 ${r.clock}` : '');

  let message = view.message;
  if (live && locationError && view.dest && !manual) message = { kind: 'error', text: locationError };

  // 로딩이 20초를 넘으면 그만 돌리고, 이유와 "다시 시도"를 보여 준다.
  const loading = Boolean(view.dest) && !view.card && !message && (view.results ? view.results.items.length === 0 : true);
  if (loading && !stuck && !watchdog) {
    watchdog = setTimeout(() => {
      watchdog = null;
      stuck = true;
      stuckWhy = phase;
      if (tripView && screen === 'trip') renderTrip(tripView);
    }, LOADING_MAX_MS);
  }
  if (!loading) {
    clearTimeout(watchdog);
    watchdog = null;
    stuck = false;
  }
  if (loading && stuck) {
    const why = stuckWhy === 'locate' ? '브라우저가 지금 위치를 알려 주지 않았습니다.'
      : stuckWhy === 'server' ? '서버가 아직 답하지 않았습니다.'
        : live && !manual ? '지금 위치를 아직 받지 못했습니다.' : '길찾기가 끝나지 않았습니다.';
    message = { kind: 'error', text: `20초 안에 길을 찾지 못했습니다. ${why} "다시 시도"를 눌러 주세요.` };
  }

  // 가운데: 처음 화면 / 찾는 중 / 결과 카드
  const card = view.card;
  const idle = !view.dest && items.length === 0 && !sm && !picking;
  $('welcome').hidden = !idle;
  $('welcome-text').textContent = live
    ? '역이나 정류장 이름을 검색하거나, 위의 바로가기를 눌러 주세요.'
    : '재생에서는 무엇을 검색해도 가상의 결과가 나옵니다. "검색"을 눌러 보세요.';
  const showFinding = Boolean(view.dest) && !card && !message && items.length === 0;
  $('finding').hidden = !showFinding;
  $('finding-text').textContent = live && !manual ? '지금 위치를 확인하고 길을 찾는 중…' : '길을 찾는 중…';

  $('card').hidden = !card || items.length > 0;
  if (card) {
    const parts = tripParts(view);
    $('card-dest').textContent = `목적지 · ${view.dest}`;
    $('headline').textContent = parts.time; // 걸리는 시간을 가장 크게
    // "22:55 도착 예상" → "22:55 도착" 옆에 작게 "예상 · 기차 기다리는 시간 제외"
    const arriveMin = clockMin(card.arrive);
    const caveats = String(card.caveat || '').split(' · ').filter(Boolean);
    const missing = caveats.filter((c) => c.includes('들어 있지 않습니다')); // 역에서 목적지까지는 빠져 있다는 안내
    setText($('arrive'), arriveMin === null ? '' : `${clockText(arriveMin)} 도착`);
    setText($('arrive-est'), card.warning ? '' : caveats.filter((c) => !missing.includes(c)).join(' · '));
    setText($('card-warning'), card.warning); // 막차가 끊겼을 수 있으면 도착 시각 대신 이 안내가 나온다
    setText($('fare-note'), card.fareNote);
    $('card-chips').replaceChildren(
      ...(parts.place !== view.dest ? [el('span', 'fact soft', `${parts.place}까지의 시간`)] : []),
      ...(card.deadline ? [el('span', `fact${card.deadline.status === 'late' ? ' late' : card.deadline.status === 'tight' ? ' soft' : ''}`, card.deadline.text)] : []),
      ...parts.facts.map((text) => el('span', 'fact', text)),
      ...missing.map((text) => el('span', 'fact soft', text)),
    );
    // 이 카드는 지금 가는 길이다. 가장 빠른 길이면 "가장 빠른 길"(또는 "가장 빠름 · 가장 쌈"), 아니면 가장 빠른 길과의 차이를 적는다.
    const mine = view.options ? view.options.cards.find((c) => c.current) : null;
    $('card-kind').hidden = !mine;
    $('card-badge').textContent = mine ? mine.label : '';
    $('card-scope').textContent = mine ? mine.scope : '';
    setText($('card-diff'), mine && mine.diff);
    fillBar($('card-bar'), parts.bar, true);
    // 각 점의 예상 시각: 길을 찾은 시각에 구간 시간을 차례로 더한다.
    const total = parts.legs.reduce((sum, leg) => sum + leg.min, 0);
    const foundMin = clockMin((view.foot || []).find((text) => text.endsWith('에 찾음')));
    const startMin = card.noTimes ? null : foundMin !== null ? foundMin : arriveMin === null ? null : arriveMin - total;
    const startName = !live ? '출발 · 가상 위치' : manual ? `출발 · ${view.origin.name}` : '출발 · 지금 위치';
    $('timeline').replaceChildren(...timelineRows(parts.legs, startName, startMin, parts.place, arriveMin === null || card.noTimes ? '' : clockText(arriveMin)));
  }

  renderMap(view.map && items.length === 0 && !picking ? view.map : null);

  setText($('message'), message && message.text);
  $('message').className = `state${message && message.kind === 'error' ? ' error' : ''}`;
  setText($('detail'), '');
  // 길이 없는데 안내만 있을 때(쉬는 중, 오류, 20초 넘음)는 다시 시도할 수 있게 한다.
  $('btn-retry').hidden = !(live && view.dest && !card && message && items.length === 0) || Boolean(message && message.reload);
  showReload(message);
  renderAgentCard(items.length > 0 ? null : tripAgentCard(view.agent, view));
  $('notes').replaceChildren(...(card ? view.notes || [] : []).map((text) => el('p', '', text)));
  setText($('foot'), (view.foot || []).join(' · '));

  renderOptions(card && items.length === 0 ? view.options : null);
  renderPrefs(view, items.length > 0 || picking);

  const save = $('btn-save-home');
  save.hidden = !live || Boolean(view.dest) || picking || items.length > 0;
  if (!saveArmed) save.textContent = shortcuts.home ? '집 위치 다시 저장' : '지금 위치를 집으로 저장';

  const next = $('btn-next');
  next.hidden = live || !view.dest || !r;
  next.textContent = r && r.isLast ? '처음부터 다시' : '다음 상황';
}

// ── 가장 빠른 길(맨 위)과 다른 길 카드 ──
// 서버가 고르고 차이를 계산해 보낸 것을 그리기만 한다. 맨 위는 언제나 가장 빠른 길, 그 아래 바로가기 칩, 그 아래 다른 길.
// 지금 가는 길은 구간까지 보이는 큰 카드(#card)이고, 나머지는 [이 길로 가기]가 달린 작은 카드다.
const pickKind = (c) => (c.kinds.includes(focusKind) ? focusKind : c.kinds[0]);

function optionCard(c) {
  const box = el('article', 'card option');
  box.id = `opt-${c.id}`;
  const kind = el('p', 'route-kind');
  kind.append(el('span', '', c.label), ' ', el('small', '', c.scope));
  const hero = el('div', 'hero');
  const arrive = el('p', 'hero-arrive');
  arrive.append(el('span', '', c.arrive.replace(' 예상', '')), ' ', el('small', '', c.arrive ? '예상' : ''));
  hero.append(el('h1', '', c.time), arrive);
  box.append(kind, el('p', 'route-title', c.title), hero);
  if (c.diff) box.append(el('p', 'route-diff', c.diff));
  if (c.warning) box.append(el('p', 'warning', c.warning));
  const facts = el('div', 'facts');
  facts.append(...c.facts.map((text) => el('span', 'fact', text)));
  const bar = el('div', 'bar');
  const legs = c.legs.map(parseLeg);
  fillBar(bar, legs.map((leg) => ({ type: leg.type, min: leg.min, time: leg.time, name: leg.type === 'walk' ? leg.name : leg.title })), true);
  const go = el('button', 'btn ghost wide', '이 길로 가기');
  go.type = 'button';
  go.addEventListener('click', () => tripPost('/api/trip/pick', { kind: pickKind(c) })); // 사람이 직접 고른다. 승인 절차 없이 서버가 바꾸고 기록한다
  box.append(facts, bar, go);
  return box;
}

function renderOptions(options) {
  const stack = $('stack');
  for (const old of [...stack.querySelectorAll('.option')]) old.remove();
  const chips = $('route-chips');
  chips.hidden = !options || options.chips.length === 0;
  chips.replaceChildren();
  if (!options) {
    stack.append(chips, $('card')); // 처음 자리로
    return;
  }
  const nodeOf = (c) => (c.current ? $('card') : optionCard(c));
  const nodes = options.cards.map(nodeOf);
  chips.append(...options.chips.map((c) => chip(c.text, '', () => {
    focusKind = c.kind;
    const target = options.cards.find((x) => x.id === c.target);
    const node = target && target.current ? $('card') : document.getElementById(`opt-${c.target}`);
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
  })));
  stack.append(nodes[0], chips, ...nodes.slice(1)); // 가장 빠른 길 → 칩 → 다른 길
}

// ── 내 기준, 오늘 사정, 약속 시각 ──
// 고르면 서버에 보내고, 서버가 다시 따진 화면을 그린다. 기준을 실제로 바꾸는 것은 서버다.
function pressable(text, pressed, onClick) {
  const b = chip(text, '', onClick);
  b.setAttribute('aria-pressed', String(Boolean(pressed)));
  return b;
}

function renderPrefs(view, hide) {
  const p = view.prefs;
  $('prefs').hidden = !p || hide;
  critAskId = null;
  if (!p || hide) return;
  // 지금 기준: 사람이 고른 길의 종류. 가장 빠른 길로 가는 중이면 보이지 않는다
  const now = view.options ? view.options.criterion : '';
  setText($('skipped'), view.skipped);
  $('now-crit').hidden = !now;
  $('now-crit-text').textContent = now;
  // 오늘만 쓰는 기준 배지와 [되돌리기]
  $('today').hidden = !p.today;
  $('today-text').textContent = p.today || '';
  // 오늘 사정: 버튼 네 개와 직접 쓰기
  const tell = (note) => {
    noteOpen = false;
    tripPost('/api/trip/situation', { note });
  };
  $('situations').replaceChildren(
    ...p.situations.map((text) => pressable(text, false, () => tell(text))),
    pressable('직접 쓰기', noteOpen, () => {
      noteOpen = !noteOpen;
      renderPrefs(view, hide);
      if (noteOpen) $('note').focus();
    }),
  );
  $('note-form').hidden = !noteOpen;
  $('note').maxLength = p.noteMax;
  // AI가 이해한 기준: 승인해야 바뀐다
  const ask = p.ask;
  $('crit-ask').hidden = !ask || ask.decision === 'approved'; // 승인한 뒤에는 위의 "오늘 기준" 배지가 대신 알려 준다
  if (ask && ask.decision !== 'approved') {
    const running = ask.status === 'running';
    setText($('crit-ask-text'), running ? 'Agent가 오늘 사정을 기준으로 바꾸고 있어요…' : ask.text || '오늘 사정을 기준으로 바꾸지 못했습니다. 기준은 그대로입니다.');
    setText($('crit-ask-note'), !running && ask.failure ? `(${ask.failure})` : '');
    setText($('crit-ask-result'), ask.decision === 'approved' ? '승인했어요. 오늘은 이 기준으로 찾습니다.' : ask.decision === 'rejected' ? '거절했어요. 기준은 바뀌지 않았습니다.' : '');
    const canDecide = !running && Boolean(ask.text) && !ask.decision;
    $('crit-ask-buttons').hidden = !canDecide;
    $('btn-crit-approve').disabled = deciding;
    $('btn-crit-reject').disabled = deciding;
    if (canDecide) critAskId = ask.id;
    if (running) {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(loadTrip, AGENT_POLL_MS);
    }
  }
  // 몇 시까지?
  const d = p.deadline;
  const pick = (choice) => {
    timeOpen = false;
    tripPost('/api/trip/deadline', { choice });
  };
  $('deadline').replaceChildren(
    pressable('상관없음', d.choice === 'none' && !timeOpen, () => pick('none')),
    pressable('30분 뒤', d.choice === 'in30', () => pick('in30')),
    pressable('1시간 뒤', d.choice === 'in60', () => pick('in60')),
    pressable(d.choice === 'at' ? d.clock : '시각 고르기', d.choice === 'at' || timeOpen, () => {
      timeOpen = !timeOpen;
      renderPrefs(view, hide);
      if (timeOpen) $('deadline-time').focus();
    }),
  );
  $('time-form').hidden = !timeOpen;
}

// "오늘 기준" 제안을 승인하거나 거절한다. 기록과 확인은 서버가 한다(길 제안과 같은 승인 코드).
async function decideCriteria(decision) {
  if (deciding || !critAskId) return;
  deciding = true;
  $('btn-crit-approve').disabled = true;
  $('btn-crit-reject').disabled = true;
  try {
    await request('/api/decision', { mode: tripMode(), proposalId: critAskId, decision });
  } catch {
    // 보내지 못하면 다시 불러올 때 버튼이 그대로 나온다.
  }
  deciding = false;
  loadTrip();
}

// ── 지도 ──
// 지도가 없어도(파일을 못 불러왔거나 그리다 실패해도) 나머지 화면은 그대로 돈다.
let mapData = null;
function renderMap(data) {
  mapData = data;
  const hasMap = typeof RouteMap !== 'undefined';
  const show = Boolean(data) && screen === 'trip' && (!hasMap || RouteMap.usable());
  $('map-panel').hidden = !show || !hasMap;
  document.body.classList.toggle('has-map', show && hasMap); // 넓은 화면에서 카드를 왼쪽에, 지도를 오른쪽에 둔다
  let status = '';
  if (data && screen === 'trip') {
    if (!hasMap) status = '지도를 불러오지 못했습니다. 길 안내는 아래 카드로 그대로 볼 수 있습니다.';
    else {
      if (show) {
        try {
          RouteMap.render($('map'), data);
        } catch {
          // 지도는 덤이다. 실패해도 카드는 그대로 둔다.
        }
      }
      status = RouteMap.status(data);
      if (!RouteMap.usable()) {
        $('map-panel').hidden = true;
        document.body.classList.remove('has-map');
      }
      $('btn-locate').disabled = !RouteMap.hasOrigin();
    }
    $('map-virtual').hidden = Boolean(data.tiles);
    $('map-legend').hidden = !data.proposal;
  }
  setText($('map-status'), status);
}
if (typeof RouteMap !== 'undefined') {
  RouteMap.onChange(() => renderMap(mapData)); // 배경 지도를 못 받았을 때 한 줄로 알린다
  $('btn-locate').addEventListener('click', () => RouteMap.goToOrigin());
}

// ── 학교 (9시까지) ──

async function loadSchool() {
  const id = ++loadId;
  let view;
  try {
    view = await request(`/api/state?mode=${mode}`);
  } catch {
    view = { mode, message: offline() };
  }
  if (id === loadId && screen === 'school') renderSchool(view);
}

function schoolAgentCard(a, options) {
  if (!a) return null;
  const running = a.status === 'running';
  const p = a.proposal;
  const steps = a.steps.map((s) => `쓴 도구 · ${s.tool}: ${s.reason}`);
  const card = { id: a.id, running, compare: [], canDecide: false, approveText: '이 버스로 바꾸기', rejectText: '그대로 두기', reason: '', note: '', result: '', details: steps };
  if (running) {
    card.title = 'Agent가 다른 버스를 찾고 있어요…';
  } else if (p) {
    const leave = p.latestLeaveAt ? `늦어도 ${p.latestLeaveAt}에 나가기` : `${p.leaveAt}에 나가기`;
    card.title = `${p.routeNo}번으로 바꾸면 강의실 ${p.classAt} 도착 예상`;
    card.reason = p.reason;
    card.note = p.byAi ? '' : `AI 제안 없음 · 코드가 고른 버스입니다. (${a.failure})`;
    card.details = [`${leave} · 버스 ${p.busAt} 도착 · ${p.status}`, ...p.rejected.map((x) => `${x.routeNo}번을 고르지 않은 이유: ${x.reason}`), ...steps, `Agent가 걸린 시간 ${a.seconds}초`];
    // 지금 버스와 제안하는 버스를 위아래로 견준다. 승인한 뒤에는 계획이 이미 바뀌어서 견주지 않는다.
    const planned = (options || []).find((o) => o.planned);
    if (planned && a.decision !== 'approved') {
      card.compare = [
        { tag: '지금 버스', label: `${planned.routeNo}번`, time: planned.classAt, meta: `강의실 도착 예상 · 나갈 시각 ${planned.leaveAt} · ${planned.status}` },
        { tag: '제안하는 버스', label: `${p.routeNo}번`, time: p.classAt, meta: `강의실 도착 예상 · ${leave} · ${p.status}`, pick: true },
      ];
    }
    card.canDecide = !a.decision;
    if (a.decision === 'approved') card.result = `승인했어요. 계획을 ${p.routeNo}번으로 바꿨습니다.`;
    if (a.decision === 'rejected') card.result = '그대로 두기로 했어요. 계획은 바뀌지 않았습니다.';
  } else {
    card.title = '제안할 버스가 없습니다';
    card.reason = a.failure || '';
  }
  return card;
}

function renderSchool(view) {
  clearTimeout(pollTimer);
  $('btn-retry').hidden = true;
  setText($('school-context'), view.context);
  setText($('foot'), '');
  $('btn-save-home').hidden = true;

  // 걷는 시간 고르기
  const asking = Boolean(view.ask);
  $('ask').hidden = !asking;
  if (asking) {
    $('ask-question').textContent = view.ask.question;
    $('ask-choices').replaceChildren(...view.ask.choices.map((minutes) => {
      const b = el('button', 'btn ghost', `${minutes}분`);
      b.type = 'button';
      b.addEventListener('click', async () => {
        try {
          await request('/api/settings', { field: view.ask.field, minutes });
        } catch {
          // 저장하지 못하면 다시 불러올 때 같은 질문이 나온다.
        }
        loadSchool();
      });
      return b;
    }));
  }

  const options = view.options || [];
  const message = view.message;
  const showCard = !asking && Boolean(view.headline) && !(message && options.length === 0);
  $('school-card').hidden = !showCard;
  if (showCard) {
    // "8:10에 나가세요 · 101번 · 강의실 8:40 도착 예상" → 첫 부분을 크게
    const [first, ...rest] = String(view.headline).split(' · ');
    $('school-headline').textContent = first;
    $('school-chips').replaceChildren(...rest.map((text) => el('span', 'fact', text)));
    setText($('school-warning'), view.warning && view.warning.text);
    $('school-options').replaceChildren(...options.map((o) => {
      const li = el('li');
      const leave = o.latestLeaveAt ? `${o.leaveAt} (늦어도 ${o.latestLeaveAt})` : o.leaveAt;
      const pill = el('span', `pill${o.status === '불가' ? ' no' : o.status === '여유 부족' ? ' tight' : ''}`, o.status);
      li.append(
        icon('bus', '버스', true),
        el('span', 'opt-title', `${o.routeNo}번${o.planned ? ' · 내 계획' : ''}`),
        pill,
        el('span', 'opt-detail', `나갈 시각 ${leave} · 버스 도착 ${o.busAt} · 강의실 도착 예상 ${o.classAt}`),
      );
      return li;
    }));
  }

  setText($('message'), !asking && message ? message.text : '');
  showReload(message);
  $('message').className = `state${message && message.kind === 'error' ? ' error' : ''}`;
  setText($('detail'), !asking && message ? message.detail : '');
  $('notes').replaceChildren(...(asking ? [] : view.notes || []).map((text) => el('p', '', text)));
  renderAgentCard(asking ? null : schoolAgentCard(view.agent, options));

  const next = $('btn-next');
  next.hidden = asking || view.mode !== 'replay';
  next.textContent = view.isLast ? '처음부터 다시' : '다음 상황';
}

// ── 버튼 ──

$('btn-live').addEventListener('click', () => start(screen, 'live'));
$('btn-replay').addEventListener('click', () => start(screen, 'replay'));
$('btn-back').addEventListener('click', () => start('trip', mode));
$('btn-approve').addEventListener('click', () => decide('approved'));
$('btn-reject').addEventListener('click', () => decide('rejected'));
$('btn-save-home').addEventListener('click', saveHome);
$('btn-retry').addEventListener('click', retry);
$('btn-reload').addEventListener('click', () => window.location.reload()); // 번호 입력 화면을 다시 거친다
$('search-form').addEventListener('submit', (event) => {
  event.preventDefault(); // 글자를 칠 때가 아니라 "검색"이나 엔터를 눌렀을 때만 찾는다
  search();
});
$('btn-reset').addEventListener('click', () => {
  locationError = '';
  tripPost('/api/trip/reset', {});
});
$('btn-origin').addEventListener('click', async () => {
  if (tripView && tripView.origin && tripView.origin.manual) {
    await tripPost('/api/trip/origin/clear', {});
    sendPosition();
    return;
  }
  searchTarget = 'origin';
  $('q').value = '';
  if (tripView) renderTrip({ ...tripView, results: null, searchMessage: null });
  $('q').focus();
});
$('btn-origin-cancel').addEventListener('click', () => {
  searchTarget = 'dest';
  $('q').value = '';
  if (tripView) renderTrip({ ...tripView, results: null, searchMessage: null });
});
$('btn-fastest').addEventListener('click', () => tripPost('/api/trip/pick', { kind: 'fast' }));
$('btn-revert').addEventListener('click', () => tripPost('/api/trip/criteria/revert', {}));
$('btn-crit-approve').addEventListener('click', () => decideCriteria('approved'));
$('btn-crit-reject').addEventListener('click', () => decideCriteria('rejected'));
$('note-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const note = $('note').value.trim();
  if (!note) return;
  $('note').value = '';
  noteOpen = false;
  tripPost('/api/trip/situation', { note });
});
$('time-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const time = $('deadline-time').value;
  if (!time) return;
  timeOpen = false;
  tripPost('/api/trip/deadline', { choice: 'at', time });
});
$('btn-next').addEventListener('click', async () => {
  if (screen === 'trip') {
    await tripPost('/api/trip/replay/next', {});
    return;
  }
  const id = ++loadId;
  try {
    const view = await request('/api/replay/next', {});
    if (id === loadId && screen === 'school') renderSchool(view);
  } catch {
    loadSchool();
  }
});

start('trip', 'replay');
