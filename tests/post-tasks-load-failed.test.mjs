import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// 14 ธ.ค. 2569: หน้าแรกขึ้น "ติดปัญหา 0 · กลุ่มที่โพสต์ได้ 0" ตอนต่อฐานไม่ทัน รีเฟรชแล้ว 12 กับ 21
// โหลดไม่ได้ต้องบอกว่าโหลดไม่ได้ ห้ามโชว์ 0
const read = (p) => readFile(new URL(p, import.meta.url), 'utf8');

test('listPostTasks คืน null เมื่อโหลดไม่ได้ และไม่กลืน error ทีละก้อน', async () => {
  const src = await read('../web/lib/post-tasks.ts');
  assert.match(src, /export async function listPostTasks\(limit = 60\): Promise<PostTask\[\] \| null>/);
  const a = src.indexOf('async function loadTasks(');
  const body = src.slice(a, src.indexOf('function assemble(', a));
  assert.doesNotMatch(body, /\.catch\(\(\) => \[\]\)/);
});

test('หน้าแรกและหน้างานโพสต์ขึ้น "โหลดไม่ได้" แทน 0', async () => {
  const home = await read('../web/app/(app)/orchestrator/page.tsx');
  assert.match(home, /โหลดไม่ได้ ลองรีเฟรช/);
  assert.match(home, /value=\{postLoadFailed \? null : postedGroups7d\}/);
  assert.match(home, /!postLoadFailed && !scrap\.waiting/);
  const jobs = await read('../web/app/(app)/autopost/jobs/page.tsx');
  assert.match(jobs, /if \(loaded === null\)/);
  assert.match(jobs, /โหลดงานโพสต์ไม่ได้/);
});
