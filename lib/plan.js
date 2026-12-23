'use strict';
// 시간 계산과 상태 판단. AI 없이 코드만 한다.
//   강의실 도착 = 버스 도착 + 타는 시간 + 정류장에서 강의실까지 걷는 시간
//   나갈 시각   = 버스 도착 - 집에서 정류장까지 걷는 시간 - 여유 시간

const STATUS = { OK: '가능', TIGHT: '여유 부족', NO: '불가' };

const pad = (n) => String(n).padStart(2, '0');

// "08:10" → 490 (자정부터 몇 분). 잘못된 글이면 NaN.
function toMin(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text));
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h > 23 || min > 59 ? NaN : h * 60 + min;
}

// 490 → "08:10" (자료용)
function hhmm(min) {
  const d = ((min % 1440) + 1440) % 1440;
  return `${pad(Math.floor(d / 60))}:${pad(d % 60)}`;
}

// 490 → "8:10" (화면용)
function clock(min) {
  const d = ((min % 1440) + 1440) % 1440;
  return `${Math.floor(d / 60)}:${pad(d % 60)}`;
}

const isMinutes = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

// 설정값에 문제가 있으면 쉬운 말로 된 목록을 돌려준다. 없으면 빈 목록.
function checkSettings(settings) {
  const problems = [];
  const s = settings || {};
  if (Number.isNaN(toMin(s.arriveBy))) problems.push('도착해야 하는 시각이 올바르지 않습니다.');
  if (!isMinutes(s.walkToStopMin)) problems.push('집에서 정류장까지 걷는 시간이 없거나 올바르지 않습니다.');
  if (!isMinutes(s.walkToClassMin)) problems.push('정류장에서 강의실까지 걷는 시간이 없거나 올바르지 않습니다.');
  if (!isMinutes(s.marginMin)) problems.push('여유 시간이 없거나 올바르지 않습니다.');
  return problems;
}

// 버스마다 버스 도착, 나갈 시각, 강의실 도착, 상태를 계산한다.
// arrivals: [{ routeNo, seconds(몇 초 뒤 도착), rideMin(타는 시간) }]
// judgeLate가 false면 "9시까지 도착하는지"는 따지지 않고 나갈 시각만 본다.
function evaluate(settings, nowMin, arrivals, { judgeLate = true } = {}) {
  const problems = checkSettings(settings);
  if (!Number.isFinite(nowMin)) problems.push('지금 시각이 올바르지 않습니다.');
  if (problems.length > 0) throw new Error(problems.join(' '));

  const arriveByMin = toMin(settings.arriveBy);
  return (arrivals || [])
    .filter((a) => a && isMinutes(a.seconds) && isMinutes(a.rideMin))
    .map((a) => {
      const busAtMin = nowMin + Math.floor(a.seconds / 60); // 분 아래는 버린다 (버스가 조금 일찍 오는 쪽)
      const classAtMin = busAtMin + a.rideMin + settings.walkToClassMin;
      const latestLeaveAtMin = busAtMin - settings.walkToStopMin; // 여유 시간을 0으로 줄였을 때
      const leaveAtMin = latestLeaveAtMin - settings.marginMin;
      const lateMin = Math.max(0, classAtMin - arriveByMin);

      let status;
      if (judgeLate && lateMin > 0) status = STATUS.NO;
      else if (leaveAtMin >= nowMin) status = STATUS.OK;
      else if (latestLeaveAtMin >= nowMin) status = STATUS.TIGHT;
      else status = STATUS.NO;

      const option = {
        routeNo: String(a.routeNo),
        busAt: hhmm(busAtMin),
        leaveAt: hhmm(leaveAtMin),
        classAt: hhmm(classAtMin),
        status,
        busAtMin, leaveAtMin, latestLeaveAtMin, classAtMin, lateMin,
        rideMin: a.rideMin,
      };
      if (status === STATUS.TIGHT) option.latestLeaveAt = hhmm(latestLeaveAtMin);
      return option;
    });
}

// 처음 계획: "가능" 중 강의실에 가장 먼저 도착하는 버스. 없으면 null.
function choosePlan(options) {
  const ok = options.filter((o) => o.status === STATUS.OK);
  if (ok.length === 0) return null;
  ok.sort((a, b) => a.classAtMin - b.classAtMin || a.busAtMin - b.busAtMin);
  return { routeNo: ok[0].routeNo, busAtMin: ok[0].busAtMin };
}

// 이미 정한 버스를 지금 목록에서 찾는다. 같은 번호 중 도착 시각이 가장 가까운 것.
// maxShiftMin보다 많이 달라졌으면 다른 버스로 보고 null을 돌려준다.
function findPlanned(plan, options, maxShiftMin = Infinity) {
  if (!plan) return null;
  let best = null;
  for (const o of options) {
    if (o.routeNo !== plan.routeNo) continue;
    const shift = Math.abs(o.busAtMin - plan.busAtMin);
    if (shift <= maxShiftMin && (!best || shift < Math.abs(best.busAtMin - plan.busAtMin))) best = o;
  }
  return best;
}

// 화면에 보여 줄 내용을 만든다.
// 이미 정한 버스가 "불가"가 되어도 계획은 바꾸지 않고 경고만 낸다. (바꾸는 것은 승인을 받은 뒤의 일이다)
function buildView({ settings, nowMin, arrivals, plan = null, judgeLate = true, maxShiftMin = Infinity }) {
  const options = evaluate(settings, nowMin, arrivals, { judgeLate });

  let current = findPlanned(plan, options, maxShiftMin);
  let nextPlan = null;
  if (current) {
    nextPlan = { routeNo: current.routeNo, busAtMin: current.busAtMin };
  } else {
    nextPlan = choosePlan(options);
    current = findPlanned(nextPlan, options, 0);
  }

  let headline = '여유 있게 탈 수 있는 버스가 지금은 없습니다';
  let warning = null;
  if (current) {
    headline = `${clock(current.leaveAtMin)}에 나가세요 · ${current.routeNo}번 · 강의실 ${clock(current.classAtMin)} 도착 예상`;
    if (current.status === STATUS.NO && judgeLate && current.lateMin > 0) {
      // 늦게 됐을 때는 "몇 시에 나가세요" 대신 늦어진다는 사실을 큰 글씨로 보여 준다.
      headline = `${current.routeNo}번이 늦어져요. 이대로면 ${clock(current.classAtMin)} 도착`;
      warning = { level: 'late', text: `${current.lateMin}분 늦어요` };
    } else if (current.status === STATUS.NO) {
      headline = `지금 나가도 ${current.routeNo}번은 놓쳐요`;
    } else if (current.status === STATUS.TIGHT) {
      warning = { level: 'tight', text: `여유가 없어요. 늦어도 ${clock(current.latestLeaveAtMin)}에는 나가야 해요` };
    }
  }

  return { options, plan: nextPlan, current, headline, warning };
}

module.exports = { STATUS, toMin, hhmm, clock, checkSettings, evaluate, choosePlan, findPlanned, buildView };
