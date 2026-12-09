const express = require('express');
const router = express.Router();
const dayjs = require('dayjs');
const db = require('../lib/database');
const { requireLogin } = require('../middleware/auth');
const { getBalance, getBalanceForDate } = require('../utils/balance');
const { logEvent } = require('../utils/history');

const round2 = n => Math.round(n * 100) / 100;

function dashboardData(emp) {
  const balance = getBalance(emp.id, emp.hire_date);
  const requests = db.prepare(
    `SELECT * FROM leave_requests WHERE employee_id = ? ORDER BY requested_at DESC, id DESC LIMIT 20`
  ).all(emp.id);
  // 본인 신청의 처리 이력 (신청 → 승인/반려/취소)
  const history = db.prepare(
    `SELECT h.*, lr.start_date, lr.end_date, lr.leave_type, lr.detail, lr.is_advance
     FROM leave_request_history h
     JOIN leave_requests lr ON lr.id = h.request_id
     WHERE h.employee_id = ?
     ORDER BY h.id DESC LIMIT 30`
  ).all(emp.id);
  return { emp, balance, requests, history };
}

router.get('/', requireLogin, (req, res) => {
  const emp = req.session.employee;
  res.render('dashboard', { ...dashboardData(emp), error: null, success: req.query.success });
});

function renderError(res, emp, error) {
  return res.render('dashboard', { ...dashboardData(emp), error, success: null });
}

router.post('/request', requireLogin, (req, res) => {
  const emp = req.session.employee;
  const { leave_type, reason } = req.body;
  const type = ['full', 'half', 'quarter', 'hourly'].includes(leave_type) ? leave_type : 'full';

  let start_date, end_date, days, detail;

  if (type === 'full') {
    start_date = req.body.start_date;
    end_date = req.body.end_date;
    if (!start_date || !end_date) return renderError(res, emp, '시작일과 종료일을 입력해주세요.');
    days = dayjs(end_date).diff(dayjs(start_date), 'day') + 1;
    if (days <= 0) return renderError(res, emp, '종료일은 시작일 이후여야 합니다.');
    detail = null;
  } else if (type === 'half') {
    const date = req.body.half_date;
    const period = req.body.half_period === 'pm' ? '오후' : '오전';
    if (!date) return renderError(res, emp, '반차 사용일을 선택해주세요.');
    start_date = end_date = date;
    days = 0.5;
    detail = `${period} 반차`;
  } else if (type === 'quarter') {
    const date = req.body.quarter_date;
    const period = req.body.quarter_period; // am1, am2, pm1, pm2
    const labels = { am1: '오전 1반반차', am2: '오전 2반반차', pm1: '오후 1반반차', pm2: '오후 2반반차' };
    if (!date || !labels[period]) return renderError(res, emp, '반반차 사용일과 시간대를 선택해주세요.');
    start_date = end_date = date;
    days = 0.25;
    detail = labels[period];
  } else if (type === 'hourly') {
    const date = req.body.hourly_date;
    const startHour = parseInt(req.body.hourly_start_hour, 10);
    const hours = parseInt(req.body.hourly_hours, 10);
    if (!date || isNaN(startHour) || isNaN(hours) || hours < 1 || hours > 7) {
      return renderError(res, emp, '시차 사용일, 시작 시각, 사용 시간을 선택해주세요 (1~7시간, 1시간 단위).');
    }
    const from = `${String(startHour).padStart(2, '0')}:00`;
    const to = `${String(startHour + hours).padStart(2, '0')}:00`;
    start_date = end_date = date;
    days = Math.round((hours / 8) * 100) / 100; // 1일 = 8시간 기준 환산
    detail = `${from}~${to} (${hours}시간)`;
  }

  // 사용일이 속한 연차연도 기준으로 선사용 필요 여부 판단
  const balance = getBalanceForDate(emp.id, emp.hire_date, start_date);
  const wantsAdvance = req.body.is_advance === '1';
  let isAdvance = 0;
  let advanceEstimate = 0;

  if (days > balance.available + 1e-9) {
    if (!wantsAdvance) {
      return renderError(
        res, emp,
        `잔여 연차(${balance.available}일)를 초과했습니다. (신청: ${days}일) ` +
        `발생 전 연차를 미리 사용하려면 '연차 선사용으로 신청'을 체크해서 신청해주세요.`
      );
    }
    isAdvance = 1;
    advanceEstimate = round2(days - balance.available);
  }

  const save = db.transaction(() => {
    const info = db.prepare(
      `INSERT INTO leave_requests (employee_id, start_date, end_date, days, reason, status, leave_type, detail, is_advance, advance_days)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
    ).run(emp.id, start_date, end_date, days, reason || '', type, detail, isAdvance, advanceEstimate);

    logEvent({
      requestId: info.lastInsertRowid,
      employeeId: emp.id,
      action: 'requested',
      actor: emp,
      days,
      advanceDays: advanceEstimate,
      note: isAdvance ? `연차 선사용 신청 (선사용 예정 ${advanceEstimate}일, 신청 당시 사용 가능 잔여 ${balance.available}일)` : null,
    });
  });
  save();

  let msg = '신청이 접수되었습니다.';
  if (isAdvance) msg = `연차 선사용으로 접수되었습니다. (이 중 ${advanceEstimate}일은 발생 전 연차를 미리 사용하는 일수이며, 관리자 승인 후 확정됩니다.)`;
  else if (wantsAdvance) msg = '잔여 연차 범위 안이라 일반 연차로 접수되었습니다.';
  res.redirect('/?success=' + encodeURIComponent(msg));
});

router.post('/request/:id/cancel', requireLogin, (req, res) => {
  const emp = req.session.employee;
  const reqRow = db.prepare(`SELECT * FROM leave_requests WHERE id = ? AND employee_id = ?`).get(req.params.id, emp.id);
  if (reqRow && reqRow.status === 'pending') {
    const cancel = db.transaction(() => {
      db.prepare(`UPDATE leave_requests SET status = 'cancelled', processed_at = datetime('now') WHERE id = ?`).run(reqRow.id);
      logEvent({
        requestId: reqRow.id, employeeId: emp.id, action: 'cancelled', actor: emp,
        days: reqRow.days, advanceDays: reqRow.advance_days, note: '신청자 본인 취소',
      });
    });
    cancel();
  }
  res.redirect('/');
});

module.exports = router;
