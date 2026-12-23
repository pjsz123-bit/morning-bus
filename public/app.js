'use strict';
// 화면. 서버가 계산한 결과를 보여 주기만 한다. 글은 모두 textContent로 넣는다.

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30000;
const AGENT_POLL_MS = 1000; // Agent가 도는 동안 진행 상황을 다시 물어보는 간격

let goal = 'school'; // 'school'(등교) | 'home'(집으로)
let mode = 'replay'; // 'live'(실시간) | 'replay'(재생)
let timer = null;
let loadId = 0;
let pollTimer = null;
let proposalId = null;
let deciding = false; // 승인/거절을 보내는 중에는 버튼을 잠근다
let locationError = ''; // 위치를 못 얻은 이유 (집으로 · 실시간)
let saveArmed = false; // 집 위치를 덮어쓰기 전에 한 번 더 누르게 한다

// 서버에 알려 주는 모드 이름
const apiMode = () => (goal === 'home' ? (mode === 'live' ? 'home' : 'home-replay') : mode);

function setText(el, text) {
  el.textContent = text || '';
  el.hidden = !text;
}

function lines(texts, tag) {
  return texts.map((text) => {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
  });
}

function setMode(nextGoal, nextMode) {
  goal = nextGoal;
  mode = nextMode;
  $('btn-school').setAttribute('aria-pressed', String(goal === 'school'));
  $('btn-home').setAttribute('aria-pressed', String(goal === 'home'));
  $('btn-live').setAttribute('aria-pressed', String(mode === 'live'));
  $('btn-replay').setAttribute('aria-pressed', String(mode === 'replay'));
  $('badge').hidden = mode !== 'replay'; // 재생 모드에서는 항상 표시
  $('btn-next').hidden = true;
  locationError = '';
  saveArmed = false;
  clearInterval(timer);
  clearTimeout(pollTimer);
  timer = null;
  if (mode === 'live') timer = setInterval(goal === 'home' ? sendPosition : load, REFRESH_MS);
  load();
  if (goal === 'home' && mode === 'live') sendPosition();
}

async function request(url, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(url, options);
  return res.json();
}

const show = (view) => (goal === 'home' ? renderHome(view) : render(view));

async function load() {
  const id = ++loadId;
  const wasGoal = goal;
  let view;
  try {
    view = await request(goal === 'home' ? `/api/home/state?mode=${apiMode()}` : `/api/state?mode=${mode}`);
  } catch {
    view = { mode: goal === 'home' ? apiMode() : undefined, message: { kind: 'error', text: '서버에 연결하지 못했습니다. node server.js 가 켜져 있는지 확인해 주세요.' } };
  }
  if (id === loadId && wasGoal === goal) show(view); // 더 나중에 누른 것이 있으면 버린다
}

// ── 승인 / 거절 (등교와 집으로가 같이 쓴다) ──

async function decide(decision) {
  if (deciding || !proposalId) return; // 여러 번 눌러도 한 번만 보낸다
  deciding = true;
  $('btn-approve').disabled = true;
  $('btn-reject').disabled = true;
  try {
    await request('/api/decision', { mode: apiMode(), proposalId, decision });
  } catch {
    // 보내지 못하면 다시 불러올 때 버튼이 그대로 나온다.
  }
  deciding = false;
  load();
}

function renderDecision(a, canDecide, approveText, approvedText) {
  $('agent-buttons').hidden = !canDecide;
  $('btn-approve').textContent = approveText;
  $('btn-approve').disabled = deciding;
  $('btn-reject').disabled = deciding;
  if (canDecide) proposalId = a.id;
  let result = '';
  if (a.decision === 'approved') result = approvedText;
  if (a.decision === 'rejected') result = '그대로 두기로 했어요. 계획은 바뀌지 않았습니다.';
  setText($('agent-result'), result);
  if (a.status === 'running') pollTimer = setTimeout(load, AGENT_POLL_MS);
}

// ── 등교 ──

// Agent가 쓴 도구와 이유, 제안, 승인 버튼. AI가 쓴 글도 모두 textContent로 넣는다.
function renderAgent(a) {
  $('agent').hidden = !a;
  proposalId = null;
  if (!a) return;
  const running = a.status === 'running';
  const p = a.proposal;

  setText($('agent-title'), running ? 'Agent가 다른 버스를 찾고 있어요…' : `Agent가 한 일 (${a.seconds}초)`);
  $('agent-steps').replaceChildren(...lines(a.steps.map((s) => `${s.tool}: ${s.reason}`), 'li'));

  let proposal = '';
  if (p) {
    const leave = p.latestLeaveAt ? `늦어도 ${p.latestLeaveAt}에 나가기` : `${p.leaveAt}에 나가기`;
    proposal = `제안: ${p.routeNo}번으로 바꾸기 · ${leave} · 버스 ${p.busAt} 도착 · 강의실 ${p.classAt} 도착 예상 (${p.status})`;
  } else if (!running) {
    proposal = `제안할 버스가 없습니다. ${a.failure || ''}`;
  }
  setText($('agent-proposal'), proposal);
  setText($('agent-note'), p && !p.byAi ? `AI 제안 없음 · 코드가 고른 버스입니다. (${a.failure})` : '');
  setText($('agent-reason'), p ? `고른 이유: ${p.reason}` : '');
  $('agent-rejected').replaceChildren(...lines(p ? p.rejected.map((r) => `${r.routeNo}번을 고르지 않은 이유: ${r.reason}`) : [], 'li'));
  renderDecision(a, Boolean(p) && !running && !a.decision, '이 버스로 바꾸기', p ? `승인했어요. 계획을 ${p.routeNo}번으로 바꿨습니다.` : '');
}

function render(view) {
  clearTimeout(pollTimer);
  setText($('context'), view.context);
  setText($('estimate'), '');
  $('legs').replaceChildren();
  $('btn-save-home').hidden = true;

  // 걷는 시간 고르기 화면
  const asking = Boolean(view.ask);
  $('ask').hidden = !asking;
  $('plan').hidden = asking;
  if (asking) {
    $('ask-question').textContent = view.ask.question;
    const buttons = view.ask.choices.map((minutes) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `${minutes}분`;
      b.addEventListener('click', async () => {
        try {
          await request('/api/settings', { field: view.ask.field, minutes });
        } catch {
          // 저장하지 못하면 다시 불러올 때 같은 질문이 나온다.
        }
        load();
      });
      return b;
    });
    $('ask-choices').replaceChildren(...buttons);
    $('btn-next').hidden = true;
    renderAgent(null);
    return;
  }

  const options = view.options || [];
  const message = view.message;
  // 오류이거나 오는 버스가 없으면 큰 글씨 자리에 안내 문구만 보여 준다.
  setText($('headline'), message && options.length === 0 ? '' : view.headline);

  const warning = $('warning');
  setText(warning, view.warning && view.warning.text);
  warning.className = view.warning ? view.warning.level : '';

  const msg = $('message');
  setText(msg, message && message.text);
  msg.className = message ? message.kind : '';
  setText($('detail'), message && message.detail);

  $('notes').replaceChildren(...lines(view.notes || [], 'p'));
  renderAgent(view.agent);

  const rows = options.map((o) => {
    const tr = document.createElement('tr');
    if (o.planned) tr.className = 'planned';
    const leave = o.latestLeaveAt ? `${o.leaveAt} (늦어도 ${o.latestLeaveAt})` : o.leaveAt;
    const cells = [`${o.routeNo}번${o.planned ? ' · 내 계획' : ''}`, leave, o.busAt, o.classAt, o.status];
    cells.forEach((text, i) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (i === 4 && o.status === '불가') td.className = 'status-no';
      if (i === 4 && o.status === '여유 부족') td.className = 'status-tight';
      tr.appendChild(td);
    });
    return tr;
  });
  $('options').querySelector('tbody').replaceChildren(...rows);
  $('options').hidden = rows.length === 0;

  const next = $('btn-next');
  next.hidden = view.mode !== 'replay';
  next.textContent = view.isLast ? '처음부터 다시' : '다음 상황';
}

// ── 집으로 ──

const LOCATION_ERRORS = {
  1: '위치를 쓸 수 있게 허락되지 않았습니다. 주소창 왼쪽의 아이콘을 눌러 이 사이트의 위치를 "허용"으로 바꿔 주세요.',
  2: '지금은 위치를 찾지 못했습니다. 와이파이를 켜면 더 잘 찾습니다. 30초 뒤에 다시 시도합니다.',
  3: '위치를 찾는 데 너무 오래 걸렸습니다. 30초 뒤에 다시 시도합니다.',
};

// 브라우저에게 지금 위치를 묻는다. { lat, lng } 또는 { error: 쉬운 말로 된 이유 }
function locate() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ error: '이 브라우저에서는 위치 기능을 쓸 수 없습니다.' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => resolve({ error: LOCATION_ERRORS[err.code] || '위치를 알 수 없습니다.' }),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 20000 },
    );
  });
}

// 지금 위치를 서버에 보낸다. 다시 찾을지(300m)는 서버가 정한다.
async function sendPosition() {
  if (goal !== 'home' || mode !== 'live') return;
  const point = await locate();
  if (goal !== 'home' || mode !== 'live') return;
  if (point.error) {
    locationError = point.error;
    load();
    return;
  }
  locationError = '';
  const id = ++loadId;
  try {
    const view = await request('/api/home/position', point);
    if (id === loadId && goal === 'home' && mode === 'live') renderHome(view);
  } catch {
    load();
  }
}

// "지금 위치를 집으로 저장". 이미 집이 있으면 한 번 더 눌러야 바뀐다.
async function saveHome(hasHome) {
  if (hasHome && !saveArmed) {
    saveArmed = true;
    $('btn-save-home').textContent = '한 번 더 누르면 지금 위치가 집이 됩니다';
    return;
  }
  saveArmed = false;
  const point = await locate();
  if (point.error) {
    locationError = point.error;
    load();
    return;
  }
  locationError = '';
  try {
    await request('/api/home/save', point);
  } catch {
    // 저장하지 못하면 버튼이 그대로 남는다.
  }
  await load();
  sendPosition();
}

// 후보, Agent의 제안(또는 "그대로 가기"), 승인 버튼.
function renderHomeAgent(a) {
  $('agent').hidden = !a;
  proposalId = null;
  if (!a) return;
  const running = a.status === 'running';
  const p = a.proposal;
  const keep = a.keep;

  setText($('agent-title'), running ? 'Agent가 더 빠른 길을 견주고 있어요…' : `Agent가 한 일 (${a.seconds}초) · 코드가 뽑은 후보`);
  $('agent-steps').replaceChildren(...lines(a.candidates.map((c) => `${c.label} · ${c.minutes}분 예상 (${c.gainMin}분 빠름) · 환승 ${c.transfers}번 · 걷기 ${c.walkM}m`), 'li'));

  let proposal = '';
  if (p) proposal = `제안: "${p.label}" 길로 바꾸기 · 집까지 ${p.minutes}분 예상 · 지금보다 ${p.gainMin}분 빠름`;
  else if (keep) proposal = 'Agent의 의견: 그대로 가기';
  else if (!running) proposal = `제안이 없습니다. ${a.failure || ''}`;
  setText($('agent-proposal'), proposal);
  setText($('agent-note'), p && !p.byAi ? `AI 제안 없음 · 코드가 고른 가장 빠른 후보입니다. (${a.failure})` : '');
  setText($('agent-reason'), p || keep ? `이유: ${(p || keep).reason}` : '');
  $('agent-rejected').replaceChildren(...lines(((p || keep || {}).rejected || []).map((r) => `"${r.label}"을 고르지 않은 이유: ${r.reason}`), 'li'));
  renderDecision(a, Boolean(p) && !running && !a.decision, '이 길로 바꾸기', '승인했어요. 계획을 이 길로 바꿨습니다.');
}

function renderHome(view) {
  clearTimeout(pollTimer);
  $('ask').hidden = true;
  $('plan').hidden = false;
  setText($('context'), view.context);
  setText($('warning'), '');
  $('options').hidden = true;

  const live = view.mode === 'home';
  const needHome = live && view.hasHome === false;
  let message = view.message;
  if (live && locationError) message = { kind: 'error', text: locationError };
  else if (needHome) message = { kind: 'empty', text: '집 위치가 아직 없습니다. 집에 있을 때 아래 버튼을 눌러 주세요.' };
  else if (live && !view.headline && !message) message = { kind: 'empty', text: '지금 위치를 확인하고 있어요…' };

  setText($('headline'), view.headline);
  setText($('estimate'), view.headline ? view.estimate : '');
  $('legs').replaceChildren(...lines(view.headline ? view.legs || [] : [], 'li'));

  const msg = $('message');
  setText(msg, message && message.text);
  msg.className = message ? message.kind : '';
  setText($('detail'), '');
  $('notes').replaceChildren(...lines(view.notes || [], 'p'));
  renderHomeAgent(view.agent);

  const save = $('btn-save-home');
  save.hidden = !live;
  if (!saveArmed) save.textContent = view.hasHome ? '집 위치 다시 저장' : '지금 위치를 집으로 저장';
  save.dataset.hasHome = view.hasHome ? '1' : '';

  const next = $('btn-next');
  next.hidden = view.mode !== 'home-replay';
  next.textContent = view.isLast ? '처음부터 다시' : '다음 상황';
}

$('btn-school').addEventListener('click', () => setMode('school', mode));
$('btn-home').addEventListener('click', () => setMode('home', mode));
$('btn-live').addEventListener('click', () => setMode(goal, 'live'));
$('btn-replay').addEventListener('click', () => setMode(goal, 'replay'));
$('btn-approve').addEventListener('click', () => decide('approved'));
$('btn-reject').addEventListener('click', () => decide('rejected'));
$('btn-save-home').addEventListener('click', () => saveHome($('btn-save-home').dataset.hasHome === '1'));
$('btn-next').addEventListener('click', async () => {
  const id = ++loadId;
  const wasGoal = goal;
  try {
    const view = await request(goal === 'home' ? '/api/home/replay/next' : '/api/replay/next', {});
    if (id === loadId && wasGoal === goal) show(view);
  } catch {
    load();
  }
});

setMode('school', 'replay');
