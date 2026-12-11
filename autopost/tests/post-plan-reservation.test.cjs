const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 11 ธ.ค. 2569 OPL6910100: รอบแรกจองกลุ่มแล้วถูกตีกลับก่อนกดโพสต์ · สั่งใหม่ด้วยบัญชีอื่น ถูกข้ามว่า "ถูกบัญชีอื่นจองไปแล้ววันนี้"
// การจองของบัญชีอื่นหมดเมื่อบัญชีนั้นไม่มีรอบกำลังวิ่ง และวันนี้ยังไม่มีโพสต์ของงานนี้ในกลุ่มนี้
test('จองคู่งาน+กลุ่ม: รับช่วงการจองที่ไม่ได้โพสต์จริงได้ · กันเมื่อเจ้าของจองยังวิ่งหรือมีโพสต์วันนี้แล้ว', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/db.js'), 'utf8');
  const start = src.indexOf('async function reserveDailyPostPair(');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(body, /ON CONFLICT \(day, job_id, fb_group_id\) DO UPDATE SET user_id = CASE/);
  assert.match(body, /post_plan_reservations\.user_id <> EXCLUDED\.user_id/);
  assert.match(body, /NOT EXISTS \(SELECT 1 FROM post_run_queue q\s+WHERE q\.user_id = post_plan_reservations\.user_id AND q\.status = 'running'\)/);
  assert.match(body, /NOT EXISTS \(SELECT 1 FROM post_logs l\s+WHERE l\.job_id = post_plan_reservations\.job_id\s+AND l\.group_id = post_plan_reservations\.fb_group_id\s+AND l\.created_at >= \(post_plan_reservations\.day::timestamp AT TIME ZONE 'Asia\/Bangkok'\)\)/);
  assert.match(body, /THEN EXCLUDED\.user_id\s+ELSE post_plan_reservations\.user_id END/);
  assert.match(body, /RETURNING \(user_id = \$3\) AS mine/);
});
