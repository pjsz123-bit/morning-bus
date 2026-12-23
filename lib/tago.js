'use strict';
// 국토교통부 TAGO 버스 API를 부르는 코드.
// 키는 실행할 때만 .env의 TAGO_KEY에서 읽고, 주소나 키를 오류 문구에 넣지 않는다.

const fs = require('node:fs');
const path = require('node:path');

const BASE = 'https://apis.data.go.kr/1613000';
const TIMEOUT_MS = 10000;
const ROWS = 500;
const MIN_ARRIVAL_GAP_MS = 30000;

// kind: nokey(키 없음) / auth(인증 오류) / api(API가 오류라고 답함) / network(연결 실패) / format(알 수 없는 답)
class TagoError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'TagoError';
    this.kind = kind;
  }
}

let cachedKey = null;

function loadKey() {
  if (cachedKey) return cachedKey;
  let raw = process.env.TAGO_KEY || '';
  if (!raw) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    } catch {
      throw new TagoError('nokey', '.env 파일을 찾지 못했습니다.');
    }
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?TAGO_KEY\s*=\s*(.*)$/);
      if (m) raw = m[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  if (!raw) throw new TagoError('nokey', '.env에 TAGO_KEY 값이 비어 있습니다.');
  // 이미 인코딩된 키(% 포함)는 그대로, 아니면 한 번만 인코딩한다.
  cachedKey = raw.includes('%') ? raw : encodeURIComponent(raw);
  return cachedKey;
}

// 혹시라도 글에 키가 섞여 있으면 지운다.
function scrub(text) {
  let out = String(text);
  if (cachedKey) {
    out = out.split(cachedKey).join('[키]');
    try {
      out = out.split(decodeURIComponent(cachedKey)).join('[키]');
    } catch {
      // 디코딩할 수 없는 키면 넘어간다.
    }
  }
  return out;
}

function toArray(items) {
  if (!items || typeof items !== 'object') return []; // 없으면 빈 문자열로 온다
  const item = items.item;
  if (item === undefined || item === null || item === '') return [];
  return Array.isArray(item) ? item : [item]; // 하나면 객체로 온다
}

async function callPage(service, operation, params, pageNo) {
  const key = loadKey();
  const query = new URLSearchParams({ ...params, _type: 'json', numOfRows: String(ROWS), pageNo: String(pageNo) });
  const url = `${BASE}/${service}/${operation}?serviceKey=${key}&${query.toString()}`;
  const label = `${operation}`;

  let res;
  let text;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    text = await res.text();
  } catch (err) {
    const code = err && err.name === 'TimeoutError' ? '시간 초과' : (err && err.cause && err.cause.code) || '연결 실패';
    throw new TagoError('network', `${label}: 서버에 연결하지 못했습니다 (${code}).`);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // 인증 오류는 XML이나 글자로 온다.
    const reason = (text.match(/<returnAuthMsg>([^<]*)<\/returnAuthMsg>/) || [])[1]
      || (text.match(/<errMsg>([^<]*)<\/errMsg>/) || [])[1];
    if (reason || /SERVICE[_ ]KEY|Unauthorized|Forbidden/i.test(text) || res.status === 401 || res.status === 403) {
      throw new TagoError('auth', scrub(`${label}: 인증 오류입니다 (${reason || 'HTTP ' + res.status}). 키가 맞는지, 이 기능을 신청했는지 확인하세요.`));
    }
    if (res.status === 404) {
      throw new TagoError('api', `${label}: 이 기능 이름을 찾을 수 없습니다 (HTTP 404).`);
    }
    throw new TagoError('format', scrub(`${label}: 알 수 없는 답이 왔습니다 (HTTP ${res.status}): ${text.slice(0, 80).replace(/\s+/g, ' ')}`));
  }

  const header = body && body.response && body.response.header;
  if (!header) {
    throw new TagoError('format', `${label}: 답의 모양이 예상과 다릅니다 (HTTP ${res.status}).`);
  }
  const code = String(header.resultCode);
  if (code === '03') return { items: [], total: 0 }; // 자료 없음
  if (code !== '00' && code !== '0') {
    const kind = ['20', '22', '30', '31', '32'].includes(code) ? 'auth' : 'api';
    throw new TagoError(kind, scrub(`${label}: API가 오류를 알렸습니다 (${code} ${header.resultMsg || ''}).`));
  }
  const b = body.response.body || {};
  return { items: toArray(b.items), total: Number(b.totalCount) || 0 };
}

// 서버가 잠깐 바쁠 때("가용한 세션이 존재하지 않습니다")와 연결 실패는 조금 기다렸다가 두 번까지 다시 부른다.
async function callPageWithRetry(service, operation, params, pageNo) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callPage(service, operation, params, pageNo);
    } catch (err) {
      const busy = err.kind === 'network' || (err.kind === 'api' && /세션/.test(err.message));
      if (!busy || attempt >= 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    }
  }
}

async function call(service, operation, params) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const { items, total } = await callPageWithRetry(service, operation, params, page);
    all.push(...items);
    if (items.length === 0 || all.length >= total) break;
  }
  return all;
}

const str = (v) => (v === undefined || v === null ? '' : String(v));

// 이름으로 정류장 찾기
async function findStops(cityCode, name) {
  const items = await call('BusSttnInfoInqireService', 'getSttnNoList', { cityCode, nodeNm: name });
  return items.map((s) => ({
    cityCode: str(cityCode),
    nodeId: str(s.nodeid),
    name: str(s.nodenm),
    nodeNo: str(s.nodeno),
    lat: Number(s.gpslati) || null,
    lng: Number(s.gpslong) || null,
  }));
}

// 정류장에 서는 노선 (여기는 nodeid, 소문자 i)
async function routesAtStop(cityCode, nodeId) {
  const items = await call('BusSttnInfoInqireService', 'getSttnThrghRouteList', { cityCode, nodeid: nodeId });
  return items.map((r) => ({
    cityCode: str(cityCode),
    routeId: str(r.routeid),
    routeNo: str(r.routeno),
    routeType: str(r.routetp),
    startName: str(r.startnodenm),
    endName: str(r.endnodenm),
  }));
}

// 노선의 정류장 순서
async function routeStops(cityCode, routeId) {
  const items = await call('BusRouteInfoInqireService', 'getRouteAcctoThrghSttnList', { cityCode, routeId });
  return items
    .map((s) => ({
      nodeId: str(s.nodeid),
      name: str(s.nodenm),
      nodeNo: str(s.nodeno),
      order: Number(s.nodeord),
    }))
    .sort((a, b) => a.order - b.order);
}

// 지금 오고 있는 버스 (여기는 nodeId, 대문자 I). 같은 정류장은 30초 안에 다시 부르지 않는다.
const arrivalCache = new Map();
async function arrivals(cityCode, nodeId) {
  const cacheKey = `${cityCode}:${nodeId}`;
  const hit = arrivalCache.get(cacheKey);
  if (hit && Date.now() - hit.at < MIN_ARRIVAL_GAP_MS) return hit.list;
  const items = await call('ArvlInfoInqireService', 'getSttnAcctoArvlPrearngeInfoList', { cityCode, nodeId });
  const list = items
    .map((a) => ({
      routeId: str(a.routeid),
      routeNo: str(a.routeno),
      stopsLeft: Number(a.arrprevstationcnt),
      seconds: Number(a.arrtime),
    }))
    .sort((a, b) => a.seconds - b.seconds);
  arrivalCache.set(cacheKey, { at: Date.now(), list });
  return list;
}

module.exports = { TagoError, findStops, routesAtStop, routeStops, arrivals, toArray, MIN_ARRIVAL_GAP_MS };
