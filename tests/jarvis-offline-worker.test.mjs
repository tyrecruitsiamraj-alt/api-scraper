import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// เจ้าของ 14 ธ.ค. 2569: "ถ้าเครื่องไม่ออนก็แค่ให้ jarvis เอาเครื่องที่ online ขึ้นมาให้เลือก"
// เดิมเครื่องหลักออฟไลน์ = บัญชีขึ้นแดง เลือกไม่ได้ ทั้งที่ช่อง "เครื่อง" ของ Jarvis เลือกเครื่องอื่นที่ออนไลน์ได้
test('เครื่องหลักออฟไลน์ แต่มีเครื่องอื่นออนไลน์ = บัญชีเลือกได้ · ไม่มีเครื่องไหนออนไลน์ = ยังแดง', () => {
  const src = fs.readFileSync(new URL('../web/lib/jarvis-options.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export function accountStatus'), src.indexOf('if (a.queue.running + a.queue.queued > 0)'));
  assert.match(fn, /const others = \(a\.online_workers \?\? \[\]\)\.filter\(\(w\) => w !== a\.worker\);/);
  assert.match(fn, /if \(others\.length === 0\) return \{ status: 'worker_offline'/);
  assert.match(fn, /return \{ status: 'ready', warning: `เครื่องหลัก \$\{a\.worker\} ออฟไลน์อยู่/);
  assert.match(src, /const onlinePostWorkers = autopostWorkers\.filter\(\(w\) => w\.online\)\.map\(\(w\) => w\.name\);/);
  assert.match(src, /online_workers: onlinePostWorkers,/);
});
