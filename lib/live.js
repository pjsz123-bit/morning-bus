'use strict';
// check.js와 server.js가 같이 쓰는 코드: 정류장 고르기, 방향 확인, 여러 도시의 도착 정보 합치기.

const tago = require('./tago');

const norm = (name) => String(name).replace(/\s+/g, '');

// "가나시장 건너" → ["가나시장건너", "가나시장"], "다라대학교" → ["다라대학교", "다라대"]
function searchTerms(name) {
  const noSpace = norm(name);
  const terms = [noSpace, name.trim().split(/\s+/)[0], noSpace.replace(/(학교|건너)$/, '')];
  return [...new Set(terms.filter((t) => t.length >= 2))];
}

async function searchStops(cityCode, name) {
  const byId = new Map();
  for (const term of searchTerms(name)) {
    for (const stop of await tago.findStops(cityCode, term)) byId.set(stop.nodeId, stop);
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'ko') || a.nodeNo.localeCompare(b.nodeNo));
}

// 방향 확인: 타는 곳 뒤에 내리는 곳이 나오는 가장 짧은 구간을 찾는다. 없으면 null.
function rideAfter(stops, boardId, alightIds) {
  let best = null;
  stops.forEach((s, i) => {
    if (s.nodeId !== boardId) return;
    for (let j = i + 1; j < stops.length; j++) {
      if (alightIds.has(stops[j].nodeId)) {
        if (!best || j - i < best.stopCount) best = { stopCount: j - i, alight: stops[j] };
        break;
      }
    }
  });
  return best;
}

// 두 좌표 사이의 거리(m). 좌표가 없으면 null.
function meters(a, b) {
  if (!a || !b || !a.lat || !a.lng || !b.lat || !b.lng) return null;
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.sqrt(x * x + y * y) * 6371000;
}

// 타는 곳은 내 설정의 정류장 하나만 쓴다.
// 내 도시에서는 정류장 번호로, 다른 도시에서는 같은 이름(그리고 150m 안)으로 찾는다.
function pickBoard(stops, city, my, ref) {
  if (city === String(my.board.cityCode)) return stops.filter((s) => s.nodeNo === String(my.board.nodeNo));
  const name = norm(ref ? ref.name : my.board.name);
  return stops.filter((s) => {
    if (norm(s.name) !== name) return false;
    const d = meters(ref, s);
    return d === null || d < 150;
  });
}

// 같은 버스가 두 도시 자료에 다 나오면 하나로 합친다.
// (번호가 같고, 도시가 다르고, 남은 시간이 90초 안으로 비슷하면 같은 버스로 본다)
function mergeArrivals(raw) {
  const merged = [];
  for (const a of [...raw].sort((x, y) => x.seconds - y.seconds)) {
    const same = merged.find((x) => x.routeNo === a.routeNo && x.cityCode !== a.cityCode && Math.abs(x.seconds - a.seconds) <= 90);
    if (same) {
      same.alsoIn = a.cityCode;
      if (!same.goesToAlight && a.goesToAlight) {
        same.goesToAlight = true;
        same.stopCount = a.stopCount;
      }
    } else {
      merged.push({ ...a });
    }
  }
  return merged;
}

// 타는 정류장(도시마다 하나)의 도착 정보를 받아 합친다.
// 한 도시가 실패해도 나머지는 계속한다. errors에 실패한 도시와 이유가 남는다.
async function fetchArrivals(boardStops, buses) {
  const busByKey = new Map(buses.map((u) => [`${u.boardNodeId}:${u.routeId}`, u]));
  const raw = [];
  const errors = [];
  for (const b of boardStops) {
    try {
      for (const a of await tago.arrivals(b.cityCode, b.nodeId)) {
        const bus = busByKey.get(`${b.nodeId}:${a.routeId}`);
        raw.push({
          cityCode: b.cityCode, boardNodeId: b.nodeId, routeId: a.routeId, routeNo: a.routeNo,
          seconds: a.seconds, stopsLeft: a.stopsLeft,
          goesToAlight: Boolean(bus), stopCount: bus ? bus.stopCount : null,
        });
      }
    } catch (err) {
      errors.push({
        cityCode: b.cityCode,
        kind: err instanceof tago.TagoError ? err.kind : 'unknown',
        message: err instanceof tago.TagoError ? err.message : '알 수 없는 오류가 났습니다.',
      });
    }
  }
  return { arrivals: mergeArrivals(raw), errors, asked: boardStops.length };
}

module.exports = { searchTerms, searchStops, rideAfter, meters, pickBoard, mergeArrivals, fetchArrivals };
