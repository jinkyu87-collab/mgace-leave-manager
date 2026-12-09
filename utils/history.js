const db = require('../lib/database');

/**
 * 신청 처리 이력 1건 기록.
 * action: requested | approved | rejected | cancelled
 */
function logEvent({ requestId, employeeId, action, actor, days = null, advanceDays = 0, remainingAfter = null, note = null }) {
  db.prepare(
    `INSERT INTO leave_request_history
       (request_id, employee_id, action, actor_id, actor_name, days, advance_days, remaining_after, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    requestId, employeeId, action,
    actor ? actor.id : null,
    actor ? actor.display_name : null,
    days, advanceDays, remainingAfter, note
  );
}

const ACTION_LABELS = {
  requested: '신청',
  approved: '승인',
  rejected: '반려',
  cancelled: '취소',
};

module.exports = { logEvent, ACTION_LABELS };
