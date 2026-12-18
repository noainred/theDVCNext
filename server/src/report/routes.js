// 주간 리포트 API — GET /api/reports/weekly?week=YYYY-MM-DD&corpId=
// 범위: 법인 조회 규칙과 같다(중앙은 전 법인, 법인 사용자는 소속 법인. corpId 가 범위 밖이면 404).
// week 는 그 날짜가 든 주(KST 월요일 시작). 없으면 이번 주. 미래 주·12주보다 오래된 주는 400.
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap, bad } from '../validate.js';
import { buildWeekly, parseWeek, weekStart, MAX_WEEKS_BACK } from './weekly.js';

export function reportRouter(db) {
  const r = express.Router();
  r.get('/reports/weekly', requireAuth, wrap((req, res) => {
    const at = Date.now();
    const cur = weekStart(at);
    let start = cur;
    if (req.query.week !== undefined && req.query.week !== '') {
      start = parseWeek(String(req.query.week));
      if (start === null) throw bad('week 는 YYYY-MM-DD 날짜입니다.');
      if (start > cur) throw bad('아직 오지 않은 주입니다.');
      if (start < cur - MAX_WEEKS_BACK * 7 * 86400000) throw bad(`${MAX_WEEKS_BACK}주보다 오래된 주는 볼 수 없습니다(이벤트·지표 보관 기간).`);
    }
    let corps;
    if (req.query.corpId) corps = [readCorpOr404(db, req.user, req.query.corpId)];
    else {
      const ids = readableCorpIds(req.user);
      corps = db.prepare('SELECT * FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
    }
    res.json({ ...buildWeekly(db, corps, start, at), prevWeek: start - 7 * 86400000 >= cur - MAX_WEEKS_BACK * 7 * 86400000, nextWeek: start < cur });
  }));
  return r;
}
