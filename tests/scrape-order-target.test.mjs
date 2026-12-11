import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/**
 * 11 ธ.ค. 2569: ใบ Scrap สั่งใหม่ขอ 10–12 คน แต่งานค้นที่ยังรอคิวอยู่ค้นต่อถึงเป้าเก่า 20
 * โควต้า JobThai วันละ 1,000 หมดกลางวัน · เจ้าของ: "เอาแค่เท่าที่เขาขอ"
 * สั่งใหม่ตอนงานรอคิว = เปลี่ยนแค่เป้าเป็นของคำสั่งล่าสุด (เกณฑ์/บัญชีคงเดิม ค้นต่อจากที่ค้างได้) · งานที่กำลังค้นไม่แก้กลางทาง
 */
test('สั่ง Scrap ใหม่ตอนงานรอคิว → เป้าเป็นของคำสั่งล่าสุด', async () => {
  const src = await readFile(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function createScrapeTaskFromSoRecruit'));
  const body = fn.slice(0, fn.indexOf('\nexport ', 10));
  assert.match(body, /else if \(existing\[0\]\.status === 'queued'\) \{/);
  assert.match(body, /UPDATE scrape_tasks SET target_count = \$2, updated_at = now\(\)\s+WHERE id = \$1 AND status = 'queued'/);
  assert.doesNotMatch(body.slice(body.indexOf("status === 'queued') {")), /^\s*SET[^`]*criteria = /m);
});
