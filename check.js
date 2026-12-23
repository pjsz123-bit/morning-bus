'use strict';
// 버스 데이터 확인: 정류장 찾기 → 탈 수 있는 버스 찾기 → 지금 오는 버스.
// 실행: node check.js

const fs = require('node:fs');
const path = require('node:path');
const tago = require('./lib/tago');
const live = require('./lib/live');

const ROUTE_FILE = path.join(__dirname, 'data', 'private', 'my-route.json');
const FOUND_FILE = path.join(__dirname, 'data', 'private', 'found.json');
// 도시 이름과 함께 찾아볼 이웃 도시는 내 경로 설정(data/private/my-route.json)에서 읽는다.
// nearbyCities: 항상 함께 조회할 도시, fallbackCities: 버스를 못 찾았을 때만 조회할 도시. 모양: [{ "cityCode": "00000", "name": "가상시" }]
const CITY_NAMES = {};
const cityList = (list) => (Array.isArray(list) ? list : []).filter((c) => c && c.cityCode).map((c) => {
  CITY_NAMES[String(c.cityCode)] = String(c.name || `도시 ${c.cityCode}`);
  return String(c.cityCode);
});

const cityName = (code) => CITY_NAMES[code] || `도시 ${code}`;
const say = (line = '') => console.log(line);

function nowKst() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).replace(' ', 'T') + '+09:00';
}

function printStops(title, stops, myNodeNo) {
  say(`  ${title}: ${stops.length}곳`);
  for (const s of stops) {
    const mine = myNodeNo && s.nodeNo === String(myNodeNo) ? '  ← 내 설정의 번호와 같음' : '';
    say(`    - ${s.name} (번호 ${s.nodeNo || '없음'}, ID ${s.nodeId})${mine}`);
  }
}

async function main() {
  const my = JSON.parse(fs.readFileSync(ROUTE_FILE, 'utf8'));
  const myCity = String(my.board.cityCode);
  // 내 도시와 이웃 도시는 항상 조회한다. 나머지는 거기서 버스를 못 찾았을 때만 조회한다.
  const always = [...new Set([myCity, ...cityList(my.nearbyCities)])];
  const extra = cityList(my.fallbackCities).filter((c) => !always.includes(c));
  const found = { checkedAt: nowKst(), citiesTried: [], cities: {}, boardStops: [], buses: [], arrivals: [], problems: [] };
  const problem = (text) => {
    found.problems.push(text);
    say(`  ⚠ 오류: ${text}`);
  };

  say('아침 버스 데이터 확인');
  say(`타는 곳: ${my.board.name} (번호 ${my.board.nodeNo}) / 내리는 곳: ${my.alight.name}`);

  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(FOUND_FILE, 'utf8'));
  } catch {
    // 처음 실행이면 파일이 없다.
  }
  const waitMs = last && last.arrivalsCheckedAtMs ? tago.MIN_ARRIVAL_GAP_MS - (Date.now() - last.arrivalsCheckedAtMs) : 0;
  const skipArrivals = waitMs > 0;
  if (!skipArrivals) found.arrivalsCheckedAtMs = Date.now();

  let ref = null; // 내 도시에서 찾은 타는 정류장 (다른 도시에서 같은 곳을 찾는 기준)
  let keyProblem = false;

  async function checkCity(city) {
    found.citiesTried.push(city);
    say('');
    say(`━━ ${cityName(city)}(${city}) 자료 ━━`);

    // 1) 정류장 찾기
    say('1) 정류장 찾기');
    let board = [];
    let alight = [];
    try {
      board = await live.searchStops(city, my.board.name);
      alight = await live.searchStops(city, my.alight.name);
    } catch (err) {
      problem(err.message);
      if (err.kind === 'auth' || err.kind === 'nokey') keyProblem = true; // 키 문제면 더 불러도 소용없다
      return;
    }
    const use = live.pickBoard(board, city, my, ref);
    if (city === myCity && use.length > 0) ref = use[0];
    const useIds = new Set(use.map((s) => s.nodeId));
    say(`  타는 정류장 후보: ${board.length}곳`);
    for (const s of board) {
      say(`    - ${s.name} (번호 ${s.nodeNo || '없음'}, ID ${s.nodeId})${useIds.has(s.nodeId) ? '  ← 타는 곳으로 씀' : ''}`);
    }
    printStops('내리는 정류장 후보', alight, city === String(my.alight.cityCode) ? my.alight.nodeNo : null);
    found.cities[city] = { board, alight };
    if (use.length === 0 || alight.length === 0) {
      say('  → 여기서는 내 정류장이 다 나오지 않았습니다.');
      return;
    }
    found.boardStops.push(...use);

    // 2) 타는 곳에 서고, 그다음에 내리는 곳에 서는 버스
    say('');
    say('2) 타는 곳 → 내리는 곳으로 가는 버스');
    const alightIds = new Set(alight.map((s) => s.nodeId));
    const stopCache = new Map();
    const buses = [];
    for (const b of use) {
      let routes;
      try {
        routes = await tago.routesAtStop(city, b.nodeId);
      } catch (err) {
        problem(err.message);
        continue;
      }
      const usable = [];
      for (const r of routes) {
        try {
          if (!stopCache.has(r.routeId)) stopCache.set(r.routeId, await tago.routeStops(city, r.routeId));
        } catch (err) {
          problem(`${r.routeNo}번: ${err.message}`);
          continue;
        }
        const ride = live.rideAfter(stopCache.get(r.routeId), b.nodeId, alightIds);
        if (ride) {
          usable.push({
            cityCode: city, routeId: r.routeId, routeNo: r.routeNo, routeType: r.routeType,
            startName: r.startName, endName: r.endName,
            boardNodeId: b.nodeId, boardName: b.name, boardNodeNo: b.nodeNo,
            alightNodeId: ride.alight.nodeId, alightName: ride.alight.name, alightNodeNo: ride.alight.nodeNo,
            stopCount: ride.stopCount,
          });
        }
      }
      say(`  ${b.name} (번호 ${b.nodeNo}): 서는 노선 ${routes.length}개, 그중 내리는 곳까지 가는 버스 ${usable.length}개`);
      for (const u of usable.sort((x, y) => x.routeNo.localeCompare(y.routeNo, 'ko', { numeric: true }))) {
        say(`    - ${u.routeNo}번 → ${u.alightName} (번호 ${u.alightNodeNo}) 까지 정류장 ${u.stopCount}개  [${u.endName} 방면]`);
      }
      buses.push(...usable);
    }
    found.buses.push(...buses);
  }

  for (const city of always) {
    if (!keyProblem) await checkCity(city);
  }
  if (found.buses.length === 0) {
    for (const city of extra) {
      if (!keyProblem && found.buses.length === 0) await checkCity(city);
    }
  }

  say('');
  say('━━ 3) 지금 오고 있는 버스 (조회한 도시를 합침) ━━');
  if (skipArrivals) {
    say(`  방금 조회해서 건너뜁니다. ${Math.ceil(waitMs / 1000)}초 뒤에 다시 실행하세요. (같은 정류장은 30초에 한 번만)`);
    found.arrivals = last.arrivals || [];
    found.arrivalsCheckedAtMs = last.arrivalsCheckedAtMs;
  } else {
    // 타는 정류장(도시마다 하나)의 도착 정보를 받아 합친다.
    const got = await live.fetchArrivals(found.boardStops, found.buses);
    found.arrivals = got.arrivals;
    for (const e of got.errors) problem(`${cityName(e.cityCode)}: ${e.message}`);
    if (found.boardStops.length === 0) say('  타는 정류장을 찾지 못해 조회하지 않았습니다.');
    else if (found.arrivals.length === 0 && got.errors.length === 0) say('  지금 오고 있는 버스가 없습니다. (오류가 아니라, 오는 버스가 없는 것입니다)');
    for (const a of found.arrivals) {
      const from = cityName(a.cityCode) + (a.alsoIn ? '·' + cityName(a.alsoIn) : '');
      say(`  - ${a.routeNo}번: 약 ${Math.floor(a.seconds / 60)}분 뒤 (정류장 ${a.stopsLeft}개 전)  ${a.goesToAlight ? '○ 내리는 곳까지 감' : '× 내리는 곳에 안 감'}  [${from} 자료]`);
    }
  }

  say('');
  say('━━ 정리 ━━');
  if (found.buses.length > 0) {
    const numbers = [...new Set(found.buses.map((u) => u.routeNo))].sort((x, y) => x.localeCompare(y, 'ko', { numeric: true }));
    say(`탈 수 있는 버스: ${numbers.join(', ')}번 (갈래까지 세면 ${found.buses.length}건)`);
  } else {
    say('탈 수 있는 버스를 찾지 못했습니다. 위의 내용을 확인하세요.');
  }
  if (found.problems.length > 0) say(`오류 ${found.problems.length}건이 있었습니다.`);
  fs.writeFileSync(FOUND_FILE, JSON.stringify(found, null, 2) + '\n');
  say('저장: data/private/found.json');
}

main().catch((err) => {
  console.error(`확인을 끝내지 못했습니다: ${err instanceof tago.TagoError ? err.message : err.name + ': ' + err.message}`);
  process.exitCode = 1;
});
