const Database = require('better-sqlite3');
const path = require('path');

const fs = require('fs');
// db/ 폴더는 Railway Volume 마운트 위치이므로 데이터 파일만 둔다 (코드 파일 금지)
const dbDir = path.join(__dirname, '..', 'db');
fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(path.join(dbDir, 'leave.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  birth_date TEXT NOT NULL,        -- YYYYMMDD
  hire_date TEXT NOT NULL,         -- YYYY-MM-DD
  department TEXT,
  role TEXT NOT NULL DEFAULT 'employee', -- employee | admin
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS leave_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  days REAL NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | cancelled
  requested_at TEXT DEFAULT (datetime('now')),
  processed_at TEXT,
  processed_by INTEGER,
  reject_reason TEXT,
  FOREIGN KEY (employee_id) REFERENCES employees(id)
);

CREATE TABLE IF NOT EXISTS promotion_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  leave_year_start TEXT NOT NULL,   -- 해당 연차 발생 회차 기준일
  stage INTEGER NOT NULL,           -- 1 = 1차 촉구, 2 = 2차(사용자 지정)
  remaining_days REAL NOT NULL,
  sent_date TEXT,
  employee_response_date TEXT,
  employee_designated_dates TEXT,
  employer_designated_dates TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sent | responded | designated
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (employee_id) REFERENCES employees(id)
);

CREATE TABLE IF NOT EXISTS leave_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  amount REAL NOT NULL,             -- 양수: 추가 부여, 음수: 차감
  reason TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  created_by INTEGER,
  FOREIGN KEY (employee_id) REFERENCES employees(id)
);

CREATE INDEX IF NOT EXISTS idx_leave_employee ON leave_requests(employee_id);
CREATE INDEX IF NOT EXISTS idx_promo_employee ON promotion_notices(employee_id);
CREATE INDEX IF NOT EXISTS idx_adjust_employee ON leave_adjustments(employee_id);
`);

// --- 마이그레이션: 기존 배포된 DB에 새 컬럼 추가 (이미 있으면 무시) ---
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('leave_requests', 'leave_type', `TEXT NOT NULL DEFAULT 'full'`); // full | half | quarter | hourly
ensureColumn('leave_requests', 'detail', `TEXT`); // 반차(오전/오후), 시차 시간범위 등 부가정보
ensureColumn('leave_requests', 'is_advance', `INTEGER NOT NULL DEFAULT 0`); // 1 = 연차 선사용 신청
ensureColumn('leave_requests', 'advance_days', `REAL NOT NULL DEFAULT 0`);  // 신청 일수 중 발생 연차를 초과해 선사용으로 처리되는 일수 (승인 시 확정)

// 신청 → 승인/반려/취소 처리 이력 (감사용, 삭제하지 않음)
db.exec(`
CREATE TABLE IF NOT EXISTS leave_request_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  employee_id INTEGER NOT NULL,
  action TEXT NOT NULL,             -- requested | approved | rejected | cancelled
  actor_id INTEGER,
  actor_name TEXT,
  days REAL,
  advance_days REAL NOT NULL DEFAULT 0,
  remaining_after REAL,             -- 해당 처리 직후 잔여 연차 (승인 시 기록, 음수 = 선사용 초과)
  note TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (request_id) REFERENCES leave_requests(id),
  FOREIGN KEY (employee_id) REFERENCES employees(id)
);
CREATE INDEX IF NOT EXISTS idx_hist_request ON leave_request_history(request_id);
CREATE INDEX IF NOT EXISTS idx_hist_employee ON leave_request_history(employee_id);
`);

// 이력 기능 도입 전에 접수된 신청은 현재 상태를 기준으로 1회만 소급 기록 (이력이 하나도 없는 신청만 대상)
(function backfillHistory() {
  const orphans = db.prepare(
    `SELECT lr.*, e.display_name AS emp_name FROM leave_requests lr
     JOIN employees e ON e.id = lr.employee_id
     WHERE NOT EXISTS (SELECT 1 FROM leave_request_history h WHERE h.request_id = lr.id)`
  ).all();
  if (orphans.length === 0) return;

  const insert = db.prepare(
    `INSERT INTO leave_request_history (request_id, employee_id, action, actor_id, actor_name, days, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const adminName = db.prepare(`SELECT display_name FROM employees WHERE id = ?`);

  const run = db.transaction(() => {
    orphans.forEach(r => {
      insert.run(r.id, r.employee_id, 'requested', r.employee_id, r.emp_name, r.days, '(이력 기능 도입 전 신청)', r.requested_at);
      if (r.status !== 'pending') {
        const actorIsAdmin = r.status === 'approved' || r.status === 'rejected';
        const actor = actorIsAdmin && r.processed_by ? adminName.get(r.processed_by) : null;
        insert.run(
          r.id, r.employee_id, r.status,
          actorIsAdmin ? r.processed_by : r.employee_id,
          actorIsAdmin ? (actor ? actor.display_name : null) : r.emp_name,
          r.days,
          r.status === 'rejected' ? (r.reject_reason || null) : '(이력 기능 도입 전 처리)',
          r.processed_at || r.requested_at
        );
      }
    });
  });
  run();
})();

module.exports = db;
