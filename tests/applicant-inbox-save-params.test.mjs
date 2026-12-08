// ทุกที่ที่บันทึกใบสมัครต้องส่งค่าครบเท่าช่องใน SQL
// 3–8 ธ.ค. 2569: เพิ่มช่อง upload_id ($13) แต่ทางบันทึก 'saved' ส่ง 12 ค่า → ฐานปัดตกทุกใบ ดึงใบสมัครล้ม 47 รอบ
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SAVE_APPLICATION_SQL } from '../src/core/applicant-inbox.js';

/** นับค่าระดับบนสุดใน `[ ... ]` (ข้ามจุลภาคในวงเล็บ/สตริง) */
function countTopLevelItems(body) {
  let depth = 0;
  let quote = null;
  let items = 0;
  let sawToken = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; sawToken = true; continue; }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) { if (sawToken) items += 1; sawToken = false; continue; }
    if (!/\s/.test(ch)) sawToken = true;
  }
  return sawToken ? items + 1 : items;
}

test('ทุกทางที่เรียก SAVE_APPLICATION_SQL ส่งค่าครบทุกช่อง', () => {
  const want = Math.max(...[...SAVE_APPLICATION_SQL.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const src = fs.readFileSync(new URL('../src/core/applicant-inbox.js', import.meta.url), 'utf8');
  const calls = [...src.matchAll(/SAVE_APPLICATION_SQL,\s*\[([\s\S]*?)\]\);/g)];
  assert.ok(calls.length >= 2, `หาเจอ ${calls.length} จุด`);
  for (const [, body] of calls) {
    assert.equal(countTopLevelItems(body), want, body.trim());
  }
});
