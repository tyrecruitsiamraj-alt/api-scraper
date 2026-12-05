const test = require('node:test');
const assert = require('node:assert/strict');
const { isIdempotentDdl } = require('../server/ddl-once');
const { isNetworkError, takeNetworkAlertSlot, networkAlertText, NETWORK_ERROR_PG } = require('../server/network-error');

test('DDL แบบ IF NOT EXISTS ทำครั้งเดียวได้ · คำสั่งอื่นต้องรันทุกครั้ง', () => {
  assert.equal(isIdempotentDdl('ALTER TABLE users ADD COLUMN IF NOT EXISTS paused_until TIMESTAMPTZ'), true);
  assert.equal(isIdempotentDdl(`\n    CREATE TABLE IF NOT EXISTS job_owners (\n      name VARCHAR(255) PRIMARY KEY)`), true);
  assert.equal(isIdempotentDdl('CREATE UNIQUE INDEX IF NOT EXISTS post_run_queue_one_running ON post_run_queue (user_id)'), true);
  assert.equal(isIdempotentDdl('SELECT * FROM users'), false);
  assert.equal(isIdempotentDdl('ALTER TABLE users DROP COLUMN x'), false);
  assert.equal(isIdempotentDdl("UPDATE users SET paused_until = NULL WHERE id = $1", ['u1']), false);
  assert.equal(isIdempotentDdl('ALTER TABLE users ADD COLUMN IF NOT EXISTS a TEXT', ['x']), false, 'มีพารามิเตอร์ = ไม่จำ');
});

test('เครื่องเข้าเว็บไม่ได้: จับใบรับรองไม่ผ่าน/เน็ตหลุด แต่ไม่จับ error อื่น', () => {
  assert.equal(isNetworkError('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://www.facebook.com/'), true);
  assert.equal(isNetworkError('net::ERR_INTERNET_DISCONNECTED'), true);
  assert.equal(isNetworkError('เก็บคอมเมนต์เกินเวลา 60 นาที (4 โพสต์)'), false);
  assert.equal(isNetworkError(null), false);
});

test('แจ้งเตือนเรื่องเน็ตไม่เกินทุก 2 ชม. และบอกว่าต้องเช็กอะไรที่เครื่อง', () => {
  const t0 = 1_000_000_000_000;
  assert.equal(takeNetworkAlertSlot(t0), true);
  assert.equal(takeNetworkAlertSlot(t0 + 60_000), false);
  assert.equal(takeNetworkAlertSlot(t0 + 2 * 3_600_000), true);
  const text = networkAlertText('SONB-RM009', 'เก็บคอมเมนต์ Facebook', 'page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://www.facebook.com/\nขั้นสุดท้าย');
  assert.match(text, /SONB-RM009/);
  assert.match(text, /ERR_CERT_AUTHORITY_INVALID/);
  assert.doesNotMatch(text, /ขั้นสุดท้าย/);
  assert.match(text, /proxy/);
});

test('รูปแบบสำหรับ Postgres ใช้ \\y เป็นขอบคำ ไม่มี \\b (Postgres แปล \\b เป็น backspace จับได้ 0 แถว)', () => {
  assert.doesNotMatch(NETWORK_ERROR_PG, /\\b/);
  assert.match(NETWORK_ERROR_PG, /\\y$/);
  assert.match(NETWORK_ERROR_PG, /CERT_/);
});
