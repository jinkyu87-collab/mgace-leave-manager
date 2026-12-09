const db = require('../lib/database');
const dayjs = require('dayjs');
const { annualLeaveEntitlement, currentLeaveYearStart, currentLeaveYearEnd } = require('./leaveCalculator');

const round2 = n => Math.round(n * 100) / 100;
const fmt = d => d.format('YYYY-MM-DD');

/**
 * 직원의 연차 현황 계산.
 *
 *  발생 연차(entitlement)   = 법정 발생 연차 + 관리자 조정값
 *  일반 사용(usedRegular)   = 이번 연차연도에 승인된 연차 중 발생 연차 범위 안에서 쓴 일수
 *  선사용(advanceUsed)      = 이번 연차연도에 승인된 연차 중 발생 연차를 초과해 미리 쓴 일수
 *  이월 선사용(carriedAdvance) = 직전 연차연도에 선사용한 일수 → 이번 연도 발생 연차에서 차감
 *  잔여(remaining)          = 발생 연차 - 이월 선사용 - 사용 합계   (음수 = 선사용 초과 상태)
 *
 * asOf 를 주면 그 날짜가 속한 연차연도 기준으로 계산한다(기본값: 오늘).
 */
function getBalance(employeeId, hireDate, asOf = dayjs()) {
  const asOfDay = dayjs(asOf);
  const legalEntitlement = annualLeaveEntitlement(hireDate, asOfDay);
  const yearStart = currentLeaveYearStart(hireDate, asOfDay);
  const yearEnd = currentLeaveYearEnd(hireDate, asOfDay);
  const prevStart = yearStart.subtract(1, 'year');

  const approved = db.prepare(
    `SELECT COALESCE(SUM(days), 0) AS days, COALESCE(SUM(advance_days), 0) AS advance
     FROM leave_requests
     WHERE employee_id = ? AND status = 'approved' AND start_date >= ? AND start_date < ?`
  ).get(employeeId, fmt(yearStart), fmt(yearEnd));

  const pending = db.prepare(
    `SELECT COALESCE(SUM(days), 0) AS days FROM leave_requests
     WHERE employee_id = ? AND status = 'pending' AND start_date >= ? AND start_date < ?`
  ).get(employeeId, fmt(yearStart), fmt(yearEnd));

  // 직전 연차연도에 선사용한 일수는 이번 연도 발생 연차에서 차감
  const carried = db.prepare(
    `SELECT COALESCE(SUM(advance_days), 0) AS advance FROM leave_requests
     WHERE employee_id = ? AND status = 'approved' AND start_date >= ? AND start_date < ?`
  ).get(employeeId, fmt(prevStart), fmt(yearStart));

  // 관리자가 수동으로 조정한 값(정정/이월 등, 양수=추가, 음수=차감)
  const adjustment = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM leave_adjustments WHERE employee_id = ?`
  ).get(employeeId);

  const entitlement = round2(legalEntitlement + adjustment.total);
  const used = round2(approved.days);
  const advanceUsed = round2(approved.advance);
  const carriedAdvance = round2(carried.advance);
  const remaining = round2(entitlement - carriedAdvance - used);

  return {
    legalEntitlement,
    adjustment: adjustment.total,
    entitlement,                                // 발생 연차
    carriedAdvance,                             // 이월 선사용(전년도 선사용 차감분)
    used,                                       // 사용 합계 (일반 + 선사용)
    usedRegular: round2(used - advanceUsed),    // 일반 사용
    advanceUsed,                                // 이번 연차연도 선사용
    advanceTotal: round2(advanceUsed + carriedAdvance),
    pending: round2(pending.days),
    remaining,                                  // 음수 가능
    available: Math.max(remaining, 0),          // 선사용 없이 쓸 수 있는 일수
    yearStart: fmt(yearStart),
    yearEnd: fmt(yearEnd),
  };
}

/** 특정 사용일(start_date)이 속한 연차연도 기준의 현황. 오늘이 속한 연도면 getBalance 와 동일. */
function getBalanceForDate(employeeId, hireDate, date) {
  const today = dayjs();
  const yearStart = currentLeaveYearStart(hireDate, today);
  const yearEnd = currentLeaveYearEnd(hireDate, today);
  const d = dayjs(date);
  const inCurrentYear = !d.isBefore(yearStart) && d.isBefore(yearEnd);
  return getBalance(employeeId, hireDate, inCurrentYear ? today : d);
}

module.exports = { getBalance, getBalanceForDate };
