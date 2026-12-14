import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// 14 ธ.ค. 2569: หน้างาน Scrap ของ LAM6911003 ขึ้น "ครบเป้าแล้ว 41/20" (นับทุกรอบ) แต่ใบ Jarvis ขึ้น 13/20 (นับรอบล่าสุด)
// ปุ่ม "รันตอนนี้" เลยหาย ค้นเพิ่มไม่ได้ · หน้างานต้องนับนิยามเดียวกับ taskRoundStart/countTaskCandidates และใบ Jarvis
const repo = await readFile(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
const fn = (name) => {
  const a = repo.indexOf(`export async function ${name}(`);
  return repo.slice(a, repo.indexOf('\nexport ', a + 10));
};

test('หน้างานและตัวโพลสถานะ นับคนเฉพาะรอบที่ Jarvis สั่งล่าสุด', () => {
  for (const name of ['listTasks', 'taskStatuses']) {
    const sql = fn(name);
    assert.match(sql, /max\(r\.created_at\) AS round_at/, name);
    assert.match(sql, /to_jsonb\(r\)->>'request_type' = 'scraping'/, name);
    assert.match(sql, /rd\.round_at IS NULL OR tc\.first_matched_at >= rd\.round_at/, name);
  }
});

test('หน้างานบอกว่านับตั้งแต่รอบไหน เป็นวันเวลาจริง', async () => {
  const page = await readFile(new URL('../web/app/(app)/scraping/[taskId]/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /สั่งรอบล่าสุด \$\{formatBangkokDateTime\(task\.round_started_at\)\}/);
});
