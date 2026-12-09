require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');

const app = express();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'mgace-leave-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 8 }, // 8시간
}));

const { ACTION_LABELS } = require('./utils/history');

app.use((req, res, next) => {
  res.locals.currentEmployee = req.session.employee || null;
  // 화면 공통 헬퍼: DB(UTC) 시각을 한국 시간으로 표시
  res.locals.fmtKST = (s) => {
    if (!s) return '-';
    const d = new Date(String(s).replace(' ', 'T') + 'Z');
    if (isNaN(d)) return s;
    return d.toLocaleString('ko-KR', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
  };
  res.locals.actionLabels = ACTION_LABELS;
  res.locals.typeLabels = { full: '연차', half: '반차', quarter: '반반차', hourly: '시차' };
  next();
});

app.use('/', require('./routes/auth'));
app.use('/', require('./routes/leave'));
app.use('/admin', require('./routes/admin'));
app.use('/admin/promotion', require('./routes/promotion'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`연차관리 시스템 실행중: http://localhost:${PORT}`));
