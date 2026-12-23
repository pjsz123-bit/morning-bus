'use strict';
// 시간표 응답(lib/odsay.js 가 받아 온 것)을 읽어서 "분"으로 바꾼다. 호출하지 않고, 늦었는지도 판단하지 않는다(판단은 lib/trip.js).
// 응답의 모양은 공식 안내(lab.odsay.com/guide/releaseReference)와 진짜 응답으로 확인했다:
//   버스 노선(busLaneDetail): busFirstTime, busLastTime = 기점에서 떠나는 첫차·막차 "05:30". 요일 구분이 없다. station[].stationID, stationDistance(기점부터의 거리 m)
//   역 시간표(searchSubwaySchedule): weekdaySchedule / saturdaySchedule / holidaySchedule 의 up(상행), down(하행) = [{ departureTime "23:14", firstLastFlag }]
//   기차(trainServiceTime): station[] = [{ trainClass, trainNo, departureTime, arrivalTime, wasteTime "00:17", runDay "매일" | "월화수목금", generalFare { weekday, weekend, holiday } }]

const DAY_START_MIN = 4 * 60; // 새벽 4시 전은 전날 운행으로 본다 (자정을 넘긴 막차)
// 날짜가 정해진 공휴일(월-일). 설, 추석, 부처님오신날, 대체공휴일, 선거일은 들어 있지 않다.
const FIXED_HOLIDAYS = ['01-01', '03-01', '05-05', '06-06', '08-15', '10-03', '10-09', '12-25'];
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

// "23:41" → 1421. 읽을 수 없으면 null.
function toMin(text) {
  const m = String(text ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[2]) > 59 || Number(m[1]) > 29) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
// 운행일 안의 분: 새벽 4시 전은 24시를 넘긴 것으로 센다 (0:20 → 1460)
const service = (min) => (min === null ? null : min % 1440 < DAY_START_MIN ? (min % 1440) + 1440 : min % 1440);

// 지금이 무슨 요일인지(한국 시간). 새벽 4시 전은 전날 운행으로 본다.
// 돌려주는 것: { type: 'weekday' | 'saturday' | 'holiday'(일요일·공휴일), label, char: '목', fareKey: 'weekday' | 'weekend' | 'holiday' }
function dayInfo(nowMs, { shift = true } = {}) {
  const kst = new Date(nowMs + 9 * 3600 * 1000 - (shift ? DAY_START_MIN * 60000 : 0));
  const dow = kst.getUTCDay();
  const red = FIXED_HOLIDAYS.includes(`${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')}`);
  const type = red || dow === 0 ? 'holiday' : dow === 6 ? 'saturday' : 'weekday';
  return { type, label: { weekday: '평일', saturday: '토요일', holiday: '일요일·공휴일' }[type], char: WEEKDAYS[dow], fareKey: red ? 'holiday' : dow === 0 || dow === 6 ? 'weekend' : 'weekday' };
}

// 버스 노선의 첫차·막차(기점 출발)와, 내가 타는 정류장이 기점에서 얼마나 먼지(km, 모르면 null).
// 돌려주는 것: { kind: 'bus', first, last, km } 또는 null. first, last 는 운행일 안의 분.
function busTable(data, stopID) {
  if (!data) return null;
  const first = service(toMin(data.busFirstTime));
  let last = service(toMin(data.busLastTime));
  if (first === null || last === null) return null;
  if (last < first) last += 1440;
  const stations = Array.isArray(data.station) ? data.station : [];
  const stop = stopID === undefined || stopID === null ? null : stations.find((s) => String(s.stationID) === String(stopID));
  const km = stop && Number.isFinite(Number(stop.stationDistance)) ? Number(stop.stationDistance) / 1000 : null;
  return { kind: 'bus', first, last, km };
}

// 역에서 그 방향(wayCode 1 상행, 2 하행)으로 떠나는 첫차·막차. 요일(type)에 맞는 시간표를 쓴다.
// 돌려주는 것: { kind: 'subway', first, last } 또는 null
function subwayTable(data, wayCode, type) {
  const day = data && data[{ weekday: 'weekdaySchedule', saturday: 'saturdaySchedule', holiday: 'holidaySchedule' }[type]];
  const list = day && day[Number(wayCode) === 1 ? 'up' : 'down'];
  const times = (Array.isArray(list) ? list : []).map((t) => service(toMin(t && t.departureTime))).filter((t) => t !== null);
  if (times.length === 0) return null;
  return { kind: 'subway', first: Math.min(...times), last: Math.max(...times) };
}

// 오늘 다니는 기차를 떠나는 순서로. day: dayInfo(지금, { shift: false })
// 돌려주는 것: [{ name: '무궁화', no, dep, rideMin, fare(원, 모르면 null) }]  dep: 그날의 분
function trains(data, day) {
  const list = data && Array.isArray(data.station) ? data.station : data && data.station ? [data.station] : [];
  return list.map((t) => {
    const dep = toMin(t.departureTime);
    const ride = toMin(t.wasteTime);
    const runs = String(t.runDay ?? '').trim();
    const fare = Number(t.generalFare && t.generalFare[day.fareKey]);
    if (dep === null || ride === null || ride <= 0 || !(runs === '매일' || runs.includes(day.char))) return null;
    return { name: String(t.trainClass ?? '').trim() || '기차', no: String(t.trainNo ?? ''), dep, rideMin: ride, fare: Number.isFinite(fare) && fare > 0 ? fare : null };
  }).filter(Boolean).sort((a, b) => a.dep - b.dep);
}

module.exports = { DAY_START_MIN, FIXED_HOLIDAYS, toMin, service, dayInfo, busTable, subwayTable, trains };
