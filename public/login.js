'use strict';
// 번호 입력 화면. 번호를 서버에 보내고, 맞으면 길 안내 화면으로 간다. 서버가 보낸 글은 textContent 로 넣는다.
(function () {
  const form = document.getElementById('gate');
  const input = document.getElementById('code');
  const button = document.getElementById('btn-enter');
  const message = document.getElementById('gate-message');
  const say = (text) => { message.textContent = text; message.hidden = !text; };

  input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 8); });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    say('');
    try {
      const res = await fetch('/api/login', { method: 'POST', credentials: 'same-origin', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: input.value }) });
      const type = (res.headers.get('content-type') || '').split(';')[0];
      const body = type === 'application/json' ? await res.json() : null;
      if (body && body.ok) { window.location.replace('/'); return; }
      say(body && body.text ? body.text : '서버에 연결하지 못했습니다. 맥에서 서버와 터널이 켜져 있는지 확인해 주세요.');
    } catch {
      say('서버에 연결하지 못했습니다. 맥에서 서버와 터널이 켜져 있는지 확인해 주세요.');
    }
    input.value = '';
    button.disabled = false;
    input.focus();
  });
})();
