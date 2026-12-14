import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// 14 ธ.ค. 2569: Jarvis ขอหน้าเดียวจบ (เดิมเพดาน 200 = 14 หน้า ทุกหน้าคำนวณทั้งช่วงใหม่ รวม 14.6 วิ)
test('post-groups ยอมให้ขอหน้าละไม่เกิน 3000 · เกินแล้วตัด · pages คิดจากขนาดที่ใช้จริง', async () => {
  const src = await readFile(new URL('../web/app/api/integrations/jarvis/post-groups/route.ts', import.meta.url), 'utf8');
  assert.match(src, /const MAX_PAGE_SIZE = 3000;/);
  assert.match(src, /const pageSize = Math\.min\(MAX_PAGE_SIZE,/);
  assert.match(src, /const pages = Math\.max\(1, Math\.ceil\(rows\.length \/ pageSize\)\);/);
  assert.match(src, /page_size: pageSize,/);
});
