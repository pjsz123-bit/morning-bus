'use strict';
// 저장해 둔 목적지: 집 하나와 최근 고른 곳 3개.
// 좌표와 이름이 들어가므로 data/private/ 에만 둔다. 기록(output/)과 AI에게 보내는 글에는 넣지 않는다.

const fs = require('node:fs');
const path = require('node:path');
const { validPoint } = require('./trip');

const FILE = path.join(__dirname, '..', 'data', 'private', 'places.json');
const LEGACY_HOME_FILE = path.join(__dirname, '..', 'data', 'private', 'home.json'); // 예전 "집으로" 모드가 쓰던 파일
const RECENT_MAX = 3;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const clean = (p) => (validPoint(p) && typeof p.name === 'string' && p.name.trim()
  ? { name: p.name.trim().slice(0, 40), kind: String(p.kind || ''), area: String(p.area || '').slice(0, 60), lat: p.lat, lng: p.lng }
  : null);

// { home: { name, lat, lng } | null, recent: [{ name, kind, area, lat, lng }] }
// places.json 이 아직 없고 예전 home.json 이 있으면 그것을 "집"으로 쓴다.
function load({ file = FILE, legacyHomeFile = LEGACY_HOME_FILE } = {}) {
  const saved = readJson(file);
  let home = saved && validPoint(saved.home) ? { name: '집', lat: saved.home.lat, lng: saved.home.lng } : null;
  if (!saved && legacyHomeFile) {
    const old = readJson(legacyHomeFile);
    if (validPoint(old)) home = { name: '집', lat: old.lat, lng: old.lng };
  }
  const recent = (saved && Array.isArray(saved.recent) ? saved.recent : []).map(clean).filter(Boolean).slice(0, RECENT_MAX);
  return { home, recent };
}

function save(data, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// 집 위치를 저장한다. 최근 고른 곳은 그대로 둔다.
function setHome(point, opts = {}) {
  if (!validPoint(point)) throw new Error('위치 값이 올바르지 않습니다.');
  const data = load(opts);
  save({ home: { lat: point.lat, lng: point.lng }, recent: data.recent }, opts.file || FILE);
}

// 방금 고른 목적지를 최근 고른 곳의 맨 앞에 넣는다. 같은 곳은 하나만 남기고, 3개까지만 둔다.
function addRecent(place, opts = {}) {
  const item = clean(place);
  if (!item) return;
  const data = load(opts);
  const recent = [item, ...data.recent.filter((r) => r.name !== item.name)].slice(0, RECENT_MAX);
  save({ home: data.home ? { lat: data.home.lat, lng: data.home.lng } : null, recent }, opts.file || FILE);
}

module.exports = { FILE, LEGACY_HOME_FILE, RECENT_MAX, load, setHome, addRecent };
