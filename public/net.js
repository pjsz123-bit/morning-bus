'use strict';
// 서버에 보낸 요청이 왜 실패했는지 가른다. 화면(app.js)과 시험이 같이 쓴다.
//   login:  접속 번호를 다시 넣어야 한다 (go: 번호 입력 화면으로 바로 보낸다)
//   server: 서버가 꺼졌거나 닿지 않는다
// 이 서버는 요청을 다른 주소로 넘기지 않고, /api 의 답은 항상 JSON 이다. 거절할 때는 글(text/plain)로 답한다.
// 401 은 접속 번호를 통과한 쿠키가 없다는 뜻이다(서버를 다시 켜면 쿠키를 못 쓴다). 이때는 번호 입력 화면으로 보낸다.
// 다른 주소로 넘겨졌거나 403 이 웹 페이지(text/html)로 왔다면 터널 쪽이 막은 것이다. 새로 고침을 권한다.
(function (root) {
  const TEXT = {
    login: '접속 번호를 다시 넣어야 해요. 새로 고침을 눌러 주세요.',
    server: '서버에 연결하지 못했습니다. node server.js 가 켜져 있는지 확인해 주세요.',
  };

  // got: { threw, aborted, type, status, contentType }  (threw: fetch 가 오류를 던짐)
  // 돌려주는 것: null(정상) 또는 { kind: 'login' | 'server', why }
  function classify(got) {
    if (got.threw) return { kind: 'server', why: got.aborted ? '20초 안에 답이 없음' : '요청이 가지 못했거나 답이 막힘' };
    if (got.type === 'opaqueredirect' || (got.status >= 300 && got.status < 400)) return { kind: 'login', why: '다른 주소로 넘겨짐' };
    const type = String(got.contentType || '').split(';')[0].trim().toLowerCase();
    if (got.status === 401) return { kind: 'login', why: '접속 번호 필요', go: true };
    if (type === 'application/json') return null;
    const why = `응답 ${got.status} · ${type || '종류 없음'}`;
    if (got.status === 403 && type === 'text/html') return { kind: 'login', why };
    return { kind: 'server', why };
  }

  // 화면에 보여 줄 안내. 로그인이 풀린 경우에는 새로 고침 버튼을 보여 준다(reload).
  function message(failure) {
    if (failure && failure.kind === 'login') return { kind: 'error', reload: true, text: TEXT.login };
    return { kind: 'error', reload: false, text: `${TEXT.server}${failure && failure.why ? ` (확인용: ${failure.why})` : ''}` };
  }

  const api = { classify, message };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Net = api;
})(typeof window !== 'undefined' ? window : globalThis);
