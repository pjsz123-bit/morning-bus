'use strict';
// 길 화면의 지도. Leaflet 1.9.4 (public/vendor/leaflet/)를 쓴다.
//   - 서버가 보낸 map 칸(출발, 목적지, 구간별 점)을 선과 점으로 그리기만 한다. 좌표는 여기서 화면에만 쓰고 저장하지 않는다.
//   - 선은 정류장을 곧게 이은 것이다. 도로 모양이 아니다.
//   - 배경 지도(OpenStreetMap 타일)는 실시간 모드에서만, 지금 보이는 부분만 받는다. 재생 모드는 배경 없이 선과 점만 그린다.
//   - Leaflet 이나 타일을 불러오지 못해도 나머지 화면은 그대로 돈다. 그때는 status() 가 알릴 말을 돌려준다.

const RouteMap = (() => {
  // OpenStreetMap 타일 사용 규칙에 적힌 주소 그대로 쓴다. 출처 표시는 지도 오른쪽 아래에 항상 보인다.
  const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const TILE_CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
  const TILE_RETRY_MS = 60000; // 타일을 못 받았으면 이만큼 지난 뒤에 다시 받아 본다

  let map = null;
  let layer = null; // 선과 점을 모아 두는 곳
  let tiles = null;
  let tilesFailedAt = 0;
  let broken = false; // Leaflet 을 쓸 수 없다
  let drawnKey = '';
  let fitKey = '';
  let lastBounds = null;
  let origin = null;
  let onChange = () => {};

  const cssVar = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  const colorOf = (type) => ({
    bus: cssVar('--bus', '#1f8a47'), subway: cssVar('--subway', '#6f42b5'), train: cssVar('--train', '#0b78b6'),
    expressbus: cssVar('--coach', '#a85e00'), intercitybus: cssVar('--coach', '#a85e00'),
  }[type] || cssVar('--other', '#3f4754'));

  function ensure(container) {
    if (map || broken) return;
    if (typeof L === 'undefined') {
      broken = true;
      return;
    }
    try {
      map = L.map(container, { zoomSnap: 0.25, attributionControl: true });
      map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
      layer = L.layerGroup().addTo(map);
      // 화면 폭이 바뀌어 지도 크기가 달라지면 길 전체가 다시 보이게 맞춘다.
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => {
          map.invalidateSize({ animate: false });
          if (lastBounds) fit(lastBounds);
        }).observe(container);
      }
    } catch {
      broken = true;
      map = null;
    }
  }

  function fit(bounds) {
    // 위쪽은 버튼, 아래쪽은 안내 글이 가리므로 여백을 더 둔다.
    map.fitBounds(bounds, { paddingTopLeft: [64, 64], paddingBottomRight: [44, 84], maxZoom: 17, animate: false });
  }

  // 배경 지도를 켜거나 끈다. 타일이 하나도 오지 않고 오류만 나면 끄고, 선만 보여 준다.
  function setTiles(want) {
    if (want && tilesFailedAt && Date.now() - tilesFailedAt < TILE_RETRY_MS) want = false;
    if (want && !tiles) {
      let loaded = 0;
      const mine = L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_CREDIT });
      mine.on('tileload', () => { loaded += 1; });
      mine.on('tileerror', () => {
        if (loaded > 0 || tiles !== mine) return;
        map.removeLayer(mine);
        tiles = null;
        tilesFailedAt = Date.now();
        onChange();
      });
      tiles = mine;
      tilesFailedAt = 0;
      mine.addTo(map);
      mine.bringToBack();
    } else if (!want && tiles) {
      map.removeLayer(tiles);
      tiles = null;
    }
  }

  function draw(data) {
    layer.clearLayers();
    const all = [];
    const add = (points, options) => {
      L.polyline(points, { interactive: false, lineCap: 'round', lineJoin: 'round', ...options }).addTo(layer);
      all.push(...points);
    };
    const accent = cssVar('--accent', '#1a56c4');
    const ink = cssVar('--walk-ink', '#3d4551');
    // 길 하나: 걷기는 점선, 타는 구간은 흰 테두리 위에 색 선. bold 는 Agent가 제안하는 길(강조색 굵은 선)이다.
    const drawRoute = (route, bold) => {
      if (!route) return;
      for (const leg of route.legs) {
        if (leg.type === 'walk') {
          add(leg.points, { color: bold ? accent : ink, weight: 5, dashArray: '1 10', opacity: 1 });
        } else {
          add(leg.points, { color: '#ffffff', weight: bold ? 13 : 9, opacity: 1 });
          add(leg.points, { color: bold ? accent : colorOf(leg.type), weight: bold ? 9 : 5, opacity: 1 });
        }
      }
      // 타고 내리는 곳: 작은 흰 점
      for (const stop of route.stops) {
        L.circleMarker(stop, { radius: bold ? 5.5 : 4.5, color: bold ? accent : ink, weight: 2, fillColor: '#ffffff', fillOpacity: 1, interactive: false }).addTo(layer);
      }
    };
    drawRoute(data.route, false);
    drawRoute(data.proposal, true);
    if (data.dest) {
      // 목적지: 핀 (모양은 style.css 의 .map-pin)
      L.marker(data.dest, { icon: L.divIcon({ className: 'map-pin', iconSize: [30, 30], iconAnchor: [15, 30] }), interactive: false, keyboard: false }).addTo(layer);
      all.push(data.dest);
    }
    if (data.origin) {
      // 출발 위치: 파란 점
      L.circleMarker(data.origin, { radius: 16, stroke: false, fillColor: accent, fillOpacity: 0.18, interactive: false }).addTo(layer);
      L.circleMarker(data.origin, { radius: 8, color: '#ffffff', weight: 3, fillColor: accent, fillOpacity: 1, interactive: false }).addTo(layer);
      all.push(data.origin);
    }
    return all;
  }

  // data: 서버가 보낸 map 칸 { tiles, origin, dest, route, proposal }
  function render(container, data) {
    ensure(container);
    if (!map) return;
    try {
      container.classList.toggle('no-tiles', !data.tiles);
      setTiles(Boolean(data.tiles));
      origin = data.origin;
      const key = JSON.stringify(data);
      if (key === drawnKey) return;
      drawnKey = key;
      const all = draw(data);
      if (all.length === 0) return;
      const bounds = L.latLngBounds(all);
      lastBounds = bounds;
      // 길 전체가 보이게 맞춘다. 이미 다 보이고 너무 작지도 않으면 그대로 둬서, 내가 움직일 때 파란 점이 옮겨 가는 것이 보이게 한다.
      // 목적지가 바뀌었거나 Agent의 제안이 새로 나왔을 때는 다시 맞춘다.
      const nextFitKey = JSON.stringify([data.dest, data.tiles, Boolean(data.proposal)]);
      let refit = nextFitKey !== fitKey && (fitKey === '' || Boolean(data.proposal) || JSON.stringify([data.dest, data.tiles]) !== JSON.stringify(JSON.parse(fitKey).slice(0, 2)));
      if (!refit) {
        const view = map.getBounds();
        const small = (bounds.getNorth() - bounds.getSouth()) < (view.getNorth() - view.getSouth()) * 0.3
          && (bounds.getEast() - bounds.getWest()) < (view.getEast() - view.getWest()) * 0.3;
        refit = !view.contains(bounds) || small;
      }
      fitKey = nextFitKey;
      if (refit) fit(bounds);
    } catch {
      broken = true;
    }
  }

  // "내 위치로": 파란 점이 가운데에 오게 한다.
  function goToOrigin() {
    if (!map || !origin) return;
    map.setView(origin, Math.max(map.getZoom(), 15), { animate: false });
  }

  // 지도 아래에 한 줄로 알릴 말. 문제가 없으면 빈 글자.
  function status(data) {
    if (broken || typeof L === 'undefined') return '지도를 불러오지 못했습니다. 길 안내는 아래 카드로 그대로 볼 수 있습니다.';
    if (data && data.tiles && !tiles && tilesFailedAt) return '배경 지도를 불러오지 못해 선만 보여 줍니다.';
    return '';
  }

  return {
    render,
    goToOrigin,
    status,
    usable: () => !broken && typeof L !== 'undefined',
    hasOrigin: () => Boolean(origin),
    onChange: (fn) => { onChange = fn; },
  };
})();
