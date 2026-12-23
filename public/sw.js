'use strict';
// 시스템 알림을 띄우는 데만 쓰는 아주 작은 서비스 워커. (안드로이드 크롬은 서비스 워커가 있어야 알림을 띄울 수 있다)
// 파일을 저장(캐시)하지 않고, 요청을 가로채지 않는다(fetch 를 듣지 않는다). 인터넷 없이 열리게 하지 않는다.
// 알림에는 버튼이 없다. 알림에서는 승인할 수 없고, 누르면 앱 화면으로 올 뿐이다. 승인은 화면에서 한다.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (pages.length > 0) return pages[0].focus();
    return self.clients.openWindow('/');
  })());
});
