'use strict';
// 우리가 직접 계산하는 요금 규칙을 모아 둔 곳. 지금은 대경선(대구권 광역철도)뿐이다. 계산은 코드가 하고 AI에게 시키지 않는다.
// 길찾기는 대경선이 낀 먼 길에도 기본요금만 준다(저장한 진짜 응답으로 확인). 그래서 대경선 몫만 요금표의 규칙으로 계산한다.
// 숫자는 아래 DAEGYEONG 한 곳에만 둔다. 2024년 12월 개통 때의 요금표(교통카드, 어른) 기준이다.

const DAEGYEONG = {
  line: /대경선/, // 구간의 노선 이름으로 대경선인지 판단한다 (진짜 응답에서 "대경선"으로 온다)
  baseWon: 1500, // 기본요금
  baseKm: 10, // 여기까지는 기본요금
  stepKm: 5, // 넘는 거리는 이만큼씩 올림해서
  stepWon: 100, // 이만큼씩 더한다
  zoneWon: 200, // 두 구간 이상을 지나면 한 번만 더한다
  transferOffWon: 750, // 버스나 도시철도와 갈아타면 대경선 요금에서 뺀다
  // 영업거리(km, 구미 기준). 북삼은 요금표에 값이 없어서 길찾기가 준 구간 거리로 어림한다.
  km: { 구미: 0, 사곡: 4.5, 왜관: 18.8, 서대구: 42.1, 대구: 46.4, 동대구: 49.6, 경산: 61.85 },
  // 요금 구간
  zones: { 구미: '경북 북부', 사곡: '경북 북부', 북삼: '경북 북부', 왜관: '경북 북부', 서대구: '대구', 대구: '대구', 동대구: '대구', 경산: '경북 남부' },
};

// 역 이름은 "대구역"으로도 "구미"로도 온다(진짜 응답으로 확인). 끝의 "역"을 떼고 견준다.
const station = (name) => String(name ?? '').trim().replace(/역$/, '');

// 대경선만 탔을 때의 요금(원). 모르는 역이면 null.
//   distanceM: 길찾기가 준 구간 거리. 영업거리 표에 없는 역(북삼)이 끼었을 때만 쓴다.
function daegyeongFare(from, to, distanceM, rule = DAEGYEONG) {
  const [a, b] = [station(from), station(to)];
  if (!Object.hasOwn(rule.zones, a) || !Object.hasOwn(rule.zones, b)) return null;
  let km;
  if (Object.hasOwn(rule.km, a) && Object.hasOwn(rule.km, b)) km = Math.abs(rule.km[a] - rule.km[b]);
  else if (Number.isFinite(distanceM) && distanceM > 0) km = distanceM / 1000;
  else return null;
  // 소수 계산이 어긋나지 않게 10m 단위의 정수로 센다.
  const over = Math.max(0, Math.round(km * 100) - rule.baseKm * 100);
  const steps = Math.ceil(over / (rule.stepKm * 100));
  return rule.baseWon + steps * rule.stepWon + (rule.zones[a] !== rule.zones[b] ? rule.zoneWon : 0);
}

const isDaegyeong = (leg, rule = DAEGYEONG) => leg.type === 'subway' && leg.lanes.some((name) => rule.line.test(name));

// 길 하나의 요금(원). 대경선이 없는 길이거나 계산할 수 없으면 null (그때는 길찾기가 준 값을 그대로 쓴다).
//   legs: lib/odsay.js 가 만든 구간들,  givenFare: 길찾기가 준 요금(모르면 null)
//   대경선만 타면 대경선 요금. 버스나 도시철도와 갈아타면 "길찾기가 준 값(버스·도시철도 몫) + 대경선 요금 - 750원".
function routeFare(legs, givenFare, rule = DAEGYEONG) {
  const rides = legs.filter((l) => l.type !== 'walk');
  const ours = rides.filter((l) => isDaegyeong(l, rule));
  if (ours.length === 0) return null;
  const fares = ours.map((l) => daegyeongFare(l.from, l.to, l.distanceM, rule));
  if (fares.some((f) => f === null)) return null;
  const line = fares.reduce((sum, f) => sum + f, 0);
  if (rides.length === ours.length) return line;
  if (!Number.isFinite(givenFare) || givenFare <= 0) return null; // 버스·도시철도 몫을 모른다
  return givenFare + line - rule.transferOffWon;
}

module.exports = { DAEGYEONG, daegyeongFare, isDaegyeong, routeFare };
