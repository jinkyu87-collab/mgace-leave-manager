const express = require('express');
const router = express.Router();
const db = require('../lib/database');
const { requireAdmin } = require('../middleware/auth');
const { recalcDisplayNames } = require('../utils/displayName');
const { getBalance, getBalanceForDate } = require('../utils/balance');
const { logEvent } = require('../utils/history');

router.get('/', requireAdmin, (req, res) => {
  const pendingCount = db.prepare(`SELECT COUNT(*) c FROM leave_requests WHERE status='pending'`).get().c;
  const employeeCount = db.prepare(`SELECT COUNT(*) c FROM employees WHERE active=1`).get().c;
  res.render('admin/dashboard', { emp: req.session.employee, pendingCount, employeeCount });
});

// ---- 직원 관리 ----
router.get('/employees', requireAdmin, (req, res) => {
  const employees = db.prepare(`SELECT * FROM employees WHERE active = 1 ORDER BY hire_date ASC`).all();
  const withBalance = employees.map(e => ({ ...e, balance: getBalance(e.id, e.hire_date) }));
  res.render('admin/employees', { emp: req.session.employee, employees: withBalance, error: req.query.error, success: req.query.success });
});

router.post('/employees', requireAdmin, (req, res) => {
  const { name, birth_date, hire_date, department, role } = req.body;
  const birthDigits = (birth_date || '').replace(/\D/g, '');

  if (!name || birthDigits.length !== 8 || !hire_date) {
    return res.redirect('/admin/employees?error=' + encodeURIComponent('이름/생년월일(8자리)/입사일을 확인해주세요.'));
  }

  const info = db.prepare(
    `INSERT INTO employees (name, display_name, birth_date, hire_date, department, role)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(name.trim(), name.trim(), birthDigits, hire_date, department || '', role === 'admin' ? 'admin' : 'employee');

  recalcDisplayNames(name.trim());
  res.redirect('/admin/employees?success=' + encodeURIComponent(`${name} 직원이 등록되었습니다.`));
});

router.post('/employees/:id/deactivate', requireAdmin, (req, res) => {
  const target = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(req.params.id);
  if (!target) return res.redirect('/admin/employees?error=' + encodeURIComponent('직원을 찾을 수 없습니다.'));

  if (target.role === 'admin') {
    return res.redirect('/admin/employees?error=' + encodeURIComponent(
      `${target.display_name}님은 관리자 계정이라 바로 퇴사처리할 수 없습니다. 먼저 '정보수정'에서 권한을 '직원'으로 바꾼 뒤 다시 시도해주세요.`
    ));
  }

  db.prepare(`UPDATE employees SET active = 0 WHERE id = ?`).run(req.params.id);
  res.redirect('/admin/employees?success=' + encodeURIComponent('퇴사 처리되었습니다.'));
});

// 연차 수동 조정 (잔여/발생 연차 직접 수정)
router.get('/employees/:id/adjust', requireAdmin, (req, res) => {
  const employee = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(req.params.id);
  if (!employee) return res.redirect('/admin/employees?error=' + encodeURIComponent('직원을 찾을 수 없습니다.'));
  const balance = getBalance(employee.id, employee.hire_date);
  const history = db.prepare(
    `SELECT * FROM leave_adjustments WHERE employee_id = ? ORDER BY created_at DESC`
  ).all(employee.id);
  res.render('admin/employee_adjust', { emp: req.session.employee, employee, balance, history, error: null });
});

router.post('/employees/:id/adjust', requireAdmin, (req, res) => {
  const employee = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(req.params.id);
  if (!employee) return res.redirect('/admin/employees?error=' + encodeURIComponent('직원을 찾을 수 없습니다.'));

  const amount = parseFloat(req.body.amount);
  const reason = (req.body.reason || '').trim();

  if (isNaN(amount) || amount === 0) {
    const balance = getBalance(employee.id, employee.hire_date);
    const history = db.prepare(`SELECT * FROM leave_adjustments WHERE employee_id = ? ORDER BY created_at DESC`).all(employee.id);
    return res.render('admin/employee_adjust', { emp: req.session.employee, employee, balance, history, error: '조정할 일수를 입력해주세요 (예: 1, -0.5).' });
  }

  db.prepare(
    `INSERT INTO leave_adjustments (employee_id, amount, reason, created_by) VALUES (?, ?, ?, ?)`
  ).run(employee.id, amount, reason, req.session.employee.id);

  res.redirect(`/admin/employees/${employee.id}/adjust`);
});

router.post('/employees/:id/adjust/:adjustId/delete', requireAdmin, (req, res) => {
  db.prepare(`DELETE FROM leave_adjustments WHERE id = ? AND employee_id = ?`).run(req.params.adjustId, req.params.id);
  res.redirect(`/admin/employees/${req.params.id}/adjust`);
});

// 일괄 등록: 엑셀에서 복사한 여러 줄(탭 또는 콤마 구분)을 한 번에 등록
router.get('/employees/bulk', requireAdmin, (req, res) => {
  res.render('admin/employees_bulk', { emp: req.session.employee, result: null });
});

router.post('/employees/bulk', requireAdmin, (req, res) => {
  const raw = req.body.bulk_text || '';
  const lines = raw.split('\n').map(l => l.trim()).filter(l => l.length > 0);

  const results = { success: [], failed: [] };
  const touchedNames = new Set();

  lines.forEach((line, idx) => {
    const cols = line.split(/\t|,/).map(c => c.trim());
    const [name, birthRaw, hireRaw, department, roleRaw] = cols;
    const birthDigits = (birthRaw || '').replace(/\D/g, '');
    const hireDate = (hireRaw || '').replace(/[.\/]/g, '-').trim();
    const hireValid = /^\d{4}-\d{1,2}-\d{1,2}$/.test(hireDate);
    const role = (roleRaw || '').trim() === '관리자' || (roleRaw || '').trim() === 'admin' ? 'admin' : 'employee';

    if (!name || birthDigits.length !== 8 || !hireValid) {
      results.failed.push({ line: idx + 1, raw: line, reason: '이름/생년월일(8자리)/입사일(YYYY-MM-DD) 형식을 확인해주세요.' });
      return;
    }

    try {
      db.prepare(
        `INSERT INTO employees (name, display_name, birth_date, hire_date, department, role)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(name, name, birthDigits, hireDate, department || '', role);
      touchedNames.add(name);
      results.success.push(name);
    } catch (e) {
      results.failed.push({ line: idx + 1, raw: line, reason: '등록 중 오류: ' + e.message });
    }
  });

  touchedNames.forEach(n => recalcDisplayNames(n));

  res.render('admin/employees_bulk', { emp: req.session.employee, result: results });
});

// 직원 정보 수정 (이름/생년월일/입사일/부서/권한 변경, 관리자 지정 포함)
router.get('/employees/:id/edit', requireAdmin, (req, res) => {
  const employee = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(req.params.id);
  if (!employee) return res.redirect('/admin/employees?error=' + encodeURIComponent('직원을 찾을 수 없습니다.'));
  res.render('admin/employee_edit', { emp: req.session.employee, employee, error: null });
});

router.post('/employees/:id/edit', requireAdmin, (req, res) => {
  const { name, birth_date, hire_date, department, role } = req.body;
  const birthDigits = (birth_date || '').replace(/\D/g, '');
  const employee = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(req.params.id);

  if (!employee) return res.redirect('/admin/employees?error=' + encodeURIComponent('직원을 찾을 수 없습니다.'));

  if (!name || birthDigits.length !== 8 || !hire_date) {
    return res.render('admin/employee_edit', { emp: req.session.employee, employee, error: '이름/생년월일(8자리)/입사일을 확인해주세요.' });
  }

  const oldName = employee.name;
  const newName = name.trim();
  const newRole = role === 'admin' ? 'admin' : 'employee';

  // 마지막 남은 관리자를 직원으로 바꾸는 것 방지
  if (employee.role === 'admin' && newRole === 'employee') {
    const adminCount = db.prepare(`SELECT COUNT(*) c FROM employees WHERE role = 'admin' AND active = 1`).get().c;
    if (adminCount <= 1) {
      return res.render('admin/employee_edit', {
        emp: req.session.employee, employee,
        error: '마지막 남은 관리자입니다. 다른 직원을 먼저 관리자로 지정한 뒤 이 계정의 권한을 변경해주세요.',
      });
    }
  }

  db.prepare(
    `UPDATE employees SET name = ?, birth_date = ?, hire_date = ?, department = ?, role = ? WHERE id = ?`
  ).run(newName, birthDigits, hire_date, department || '', newRole, req.params.id);

  // 이름이 바뀌었으면 기존 동명이인 그룹과 새 동명이인 그룹의 표시명을 모두 재계산
  recalcDisplayNames(oldName);
  recalcDisplayNames(newName);

  // 본인이 로그인 중인 계정을 수정한 경우 세션 정보도 갱신
  if (req.session.employee.id === parseInt(req.params.id, 10)) {
    const updated = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(req.params.id);
    req.session.employee = {
      id: updated.id, name: updated.name, display_name: updated.display_name,
      role: updated.role, hire_date: updated.hire_date,
    };
  }

  res.redirect('/admin/employees?success=' + encodeURIComponent(`${newName} 정보가 수정되었습니다.`));
});

// ---- 연차 신청 승인/반려 ----
const round2 = n => Math.round(n * 100) / 100;
const requestsUrl = (kind, msg, status) =>
  `/admin/requests?${status ? `status=${status}&` : ''}${kind}=${encodeURIComponent(msg)}`;

router.get('/requests', requireAdmin, (req, res) => {
  const status = req.query.status || 'pending';
  const requests = db.prepare(
    `SELECT lr.*, e.display_name, e.department, e.hire_date FROM leave_requests lr
     JOIN employees e ON e.id = lr.employee_id
     WHERE lr.status = ?
     ORDER BY lr.requested_at ASC, lr.id ASC`
  ).all(status);

  // 대기 중인 신청은 승인 판단에 필요한 현재 잔여/선사용 예정 일수를 같이 보여준다
  if (status === 'pending') {
    requests.forEach(r => {
      const b = getBalanceForDate(r.employee_id, r.hire_date, r.start_date);
      r.available = b.available;
      r.remainingNow = b.remaining;
      r.advanceIfApproved = round2(Math.max(0, r.days - b.available));
    });
  }
  res.render('admin/requests', {
    emp: req.session.employee, requests, status,
    error: req.query.error || null, success: req.query.success || null,
  });
});

router.post('/requests/:id/approve', requireAdmin, (req, res) => {
  const admin = req.session.employee;
  const r = db.prepare(
    `SELECT lr.*, e.hire_date, e.display_name AS emp_name FROM leave_requests lr
     JOIN employees e ON e.id = lr.employee_id WHERE lr.id = ?`
  ).get(req.params.id);

  if (!r || r.status !== 'pending') {
    return res.redirect(requestsUrl('error', '이미 처리되었거나 존재하지 않는 신청입니다.'));
  }

  // 승인 시점의 잔여 기준으로 선사용 일수를 확정한다
  const balance = getBalanceForDate(r.employee_id, r.hire_date, r.start_date);
  let advanceDays = 0;
  if (r.days > balance.available + 1e-9) {
    if (!r.is_advance) {
      return res.redirect(requestsUrl(
        'error',
        `${r.emp_name}님의 사용 가능 잔여(${balance.available}일)가 신청 일수(${r.days}일)보다 적어 승인할 수 없습니다. ` +
        `선사용으로 다시 신청하도록 안내하거나 반려해주세요.`
      ));
    }
    advanceDays = round2(r.days - balance.available);
  }
  const remainingAfter = round2(balance.remaining - r.days);

  const approve = db.transaction(() => {
    db.prepare(
      `UPDATE leave_requests SET status='approved', processed_at=datetime('now'), processed_by=?, advance_days=? WHERE id=?`
    ).run(admin.id, advanceDays, r.id);
    logEvent({
      requestId: r.id, employeeId: r.employee_id, action: 'approved', actor: admin,
      days: r.days, advanceDays, remainingAfter,
      note: advanceDays > 0 ? `선사용 ${advanceDays}일 포함 승인` : null,
    });
  });
  approve();

  const msg = advanceDays > 0
    ? `${r.emp_name}님 신청을 승인했습니다. (선사용 ${advanceDays}일 포함)`
    : `${r.emp_name}님 신청을 승인했습니다.`;
  res.redirect(requestsUrl('success', msg));
});

router.post('/requests/:id/reject', requireAdmin, (req, res) => {
  const admin = req.session.employee;
  const r = db.prepare(
    `SELECT lr.*, e.display_name AS emp_name FROM leave_requests lr
     JOIN employees e ON e.id = lr.employee_id WHERE lr.id = ?`
  ).get(req.params.id);

  if (!r || r.status !== 'pending') {
    return res.redirect(requestsUrl('error', '이미 처리되었거나 존재하지 않는 신청입니다.'));
  }

  const reason = (req.body.reject_reason || '').trim();
  const reject = db.transaction(() => {
    db.prepare(
      `UPDATE leave_requests SET status='rejected', processed_at=datetime('now'), processed_by=?, reject_reason=? WHERE id=?`
    ).run(admin.id, reason, r.id);
    logEvent({
      requestId: r.id, employeeId: r.employee_id, action: 'rejected', actor: admin,
      days: r.days, advanceDays: r.advance_days, note: reason || null,
    });
  });
  reject();

  res.redirect(requestsUrl('success', `${r.emp_name}님 신청을 반려했습니다.`));
});

// ---- 신청·승인·반려 이력 ----
router.get('/history', requireAdmin, (req, res) => {
  const employeeId = parseInt(req.query.employee_id, 10) || null;
  const advanceOnly = req.query.advance === '1';

  const history = db.prepare(
    `SELECT h.*, e.display_name AS emp_name,
            lr.start_date, lr.end_date, lr.leave_type, lr.detail, lr.is_advance, lr.reason
     FROM leave_request_history h
     JOIN leave_requests lr ON lr.id = h.request_id
     JOIN employees e ON e.id = h.employee_id
     WHERE (? IS NULL OR h.employee_id = ?)
       AND (? = 0 OR lr.is_advance = 1)
     ORDER BY h.id DESC
     LIMIT 500`
  ).all(employeeId, employeeId, advanceOnly ? 1 : 0);

  const employees = db.prepare(`SELECT id, display_name, active FROM employees ORDER BY display_name`).all();
  res.render('admin/history', {
    emp: req.session.employee, history, employees, employeeId, advanceOnly,
  });
});

module.exports = router;
