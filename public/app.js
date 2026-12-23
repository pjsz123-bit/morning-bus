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

async function request(url, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(url, options);
  return res.json();
}

const OFFLINE = { kind: 'error', text: '서버에 연결하지 못했습니다. node server.js 가 켜져 있는지 확인해 주세요.' };

// ── 화면과 모드 바꾸기 ──

function start(nextScreen, nextMode) {
  screen = nextScreen;
  mode = nextMode;
  searchTarget = 'dest';
  finding = false;
  locationError = '';
  saveArmed = false;
  clearInterval(timer);
  clearTimeout(pollTimer);
  $('btn-live').setAttribute('aria-pressed', String(mode === 'live'));
  $('btn-replay').setAttribute('aria-pressed', String(mode === 'replay'));
  $('badge').hidden = mode !== 'replay'; // 재생 모드에서는 항상 표시
  $('screen-trip').hidden = screen !== 'trip';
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

// card: { title, reason, note, details: [글], canDecide, id, approveText, rejectText, result, running }
function renderAgentCard(card) {
  $('agent').hidden = !card;
  proposalId = null;
  if (!card) return;
  $('agent-title').textContent = card.title;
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
    view = { mode: tripMode(), shortcuts: { home: false, recent: [] }, origin: { manual: false }, notes: [], foot: [], message: OFFLINE };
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

// 브라우저에게 지금 위치를 묻는다. { lat, lng } 또는 { error: 쉬운 말로 된 이유 }
function locate() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ error: '이 브라우저에서는 위치 기능을 쓸 수 없습니다. "출발 위치 직접 고르기"를 써 주세요.' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => resolve({ error: LOCATION_ERRORS[err.code] || '위치를 알 수 없습니다.' }),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 20000 },
    );
  });
}

// 지금 위치를 서버에 보낸다. 다시 찾을지(300m)는 서버가 정한다. 목적지가 없거나 출발 위치를 직접 골랐으면 보내지 않는다.
async function sendPosition() {
  const ready = () => screen === 'trip' && mode === 'live' && tripView && tripView.dest && !(tripView.origin && tripView.origin.manual);
  if (!ready()) return;
  if (!tripView.card) {
    finding = true;
    renderTrip(tripView);
  }
  const point = await locate();
  if (!ready()) return;
  finding = false;
  if (point.error) {
    locationError = point.error;
    renderTrip(tripView);
    return;
  }
  locationError = '';
  await tripPost('/api/trip/position', point);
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

function tripAgentCard(a) {
  if (!a) return null;
  const running = a.status === 'running';
  const p = a.proposal;
  const keep = a.keep;
  const candidates = a.candidates.map((c) => `${c.label} · ${c.time} 예상 (${c.gainMin}분 빠름) · 환승 ${c.transfers}번 · 걷기 ${c.walkM}m`);
  const rejected = ((p || keep || {}).rejected || []).map((r) => `"${r.label}"을 고르지 않은 이유: ${r.reason}`);
  const card = { id: a.id, running, canDecide: false, approveText: '이 길로 바꾸기', rejectText: '그대로 가기', reason: '', note: '', result: '', details: [] };
  if (running) {
    card.title = 'Agent가 더 빠른 길을 견주고 있어요…';
    card.details = candidates;
  } else if (p) {
    card.title = `"${p.label}" 길로 바꾸면 ${p.gainMin}분 빨라요`;
    card.reason = p.reason;
    card.note = p.byAi ? '' : `AI 제안 없음 · 코드가 고른 가장 빠른 후보입니다. (${a.failure})`;
    card.details = [`${p.time} 예상 · 환승 ${p.transfers}번 · 걷기 ${p.walkM}m`, ...rejected, `Agent가 걸린 시간 ${a.seconds}초`];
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
    text.append(el('span', 'name', s.name), el('span', 'where', [s.line, s.area].filter(Boolean).join(' · ')));
    b.append(el('span', `tag ${s.type}`, s.badge), text); // 종류를 색 배지로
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
    $('card-dest').textContent = `목적지 · ${view.dest}`;
    $('headline').textContent = card.headline;
    setText($('arrive'), card.arrive);
    setText($('caveat'), card.caveat);
    setText($('summary'), card.summary);
    $('legs').replaceChildren(...card.legs.map((leg) => {
      const li = el('li');
      const body = el('div');
      body.append(el('p', 'leg-title', leg.title));
      if (leg.detail) body.append(el('p', 'leg-detail', leg.detail));
      li.append(el('span', `tag ${leg.type}`, leg.badge), body, el('span', 'leg-time', leg.time));
      return li;
    }));
  }

  setText($('message'), message && message.text);
  $('message').className = `state${message && message.kind === 'error' ? ' error' : ''}`;
  setText($('detail'), '');
  renderAgentCard(items.length > 0 ? null : tripAgentCard(view.agent));
  $('notes').replaceChildren(...(card ? view.notes || [] : []).map((text) => el('p', '', text)));
  setText($('foot'), (view.foot || []).join(' · '));

  const save = $('btn-save-home');
  save.hidden = !live || Boolean(view.dest) || picking || items.length > 0;
  if (!saveArmed) save.textContent = shortcuts.home ? '집 위치 다시 저장' : '지금 위치를 집으로 저장';

  const next = $('btn-next');
  next.hidden = live || !view.dest || !r;
  next.textContent = r && r.isLast ? '처음부터 다시' : '다음 상황';
}

// ── 학교 (9시까지) ──

async function loadSchool() {
  const id = ++loadId;
  let view;
  try {
    view = await request(`/api/state?mode=${mode}`);
  } catch {
    view = { mode, message: OFFLINE };
  }
  if (id === loadId && screen === 'school') renderSchool(view);
}

function schoolAgentCard(a) {
  if (!a) return null;
  const running = a.status === 'running';
  const p = a.proposal;
  const steps = a.steps.map((s) => `쓴 도구 · ${s.tool}: ${s.reason}`);
  const card = { id: a.id, running, canDecide: false, approveText: '이 버스로 바꾸기', rejectText: '그대로 두기', reason: '', note: '', result: '', details: steps };
  if (running) {
    card.title = 'Agent가 다른 버스를 찾고 있어요…';
  } else if (p) {
    const leave = p.latestLeaveAt ? `늦어도 ${p.latestLeaveAt}에 나가기` : `${p.leaveAt}에 나가기`;
    card.title = `${p.routeNo}번으로 바꾸면 강의실 ${p.classAt} 도착 예상`;
    card.reason = p.reason;
    card.note = p.byAi ? '' : `AI 제안 없음 · 코드가 고른 버스입니다. (${a.failure})`;
    card.details = [`${leave} · 버스 ${p.busAt} 도착 · ${p.status}`, ...p.rejected.map((x) => `${x.routeNo}번을 고르지 않은 이유: ${x.reason}`), ...steps, `Agent가 걸린 시간 ${a.seconds}초`];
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
    setText($('school-sub'), rest.join(' · '));
    setText($('school-warning'), view.warning && view.warning.text);
    $('school-options').replaceChildren(...options.map((o) => {
      const li = el('li');
      const leave = o.latestLeaveAt ? `${o.leaveAt} (늦어도 ${o.latestLeaveAt})` : o.leaveAt;
      const pill = el('span', `pill${o.status === '불가' ? ' no' : o.status === '여유 부족' ? ' tight' : ''}`, o.status);
      li.append(
        el('span', 'opt-title', `${o.routeNo}번${o.planned ? ' · 내 계획' : ''}`),
        pill,
        el('span', 'opt-detail', `나갈 시각 ${leave} · 버스 도착 ${o.busAt} · 강의실 도착 예상 ${o.classAt}`),
      );
      return li;
    }));
  }

  setText($('message'), !asking && message ? message.text : '');
  $('message').className = `state${message && message.kind === 'error' ? ' error' : ''}`;
  setText($('detail'), !asking && message ? message.detail : '');
  $('notes').replaceChildren(...(asking ? [] : view.notes || []).map((text) => el('p', '', text)));
  renderAgentCard(asking ? null : schoolAgentCard(view.agent));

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
