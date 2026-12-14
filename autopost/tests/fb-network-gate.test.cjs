const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fbNetworkClearSql, FB_NETWORK_PAUSE_MINUTES } = require('../server/fb-network-gate');

// 14 ธ.ค. 2569: เน็ต RM009 เข้า Facebook ไม่ได้ช่วงกลางคืน/วันหยุด ระบบหยิบงานไปล้มทีละงานจนหมดคิว
// เจ้าของ: ไม่ล็อกเวลางาน · ล่มเมื่อไรพัก กลับมาออนไลน์ก็ทำต่อ
test('เน็ตเพิ่งล้ม = พักงาน Facebook ทั้งเครื่อง 30 นาที ดูทั้งคิวโพสต์และคิวเก็บคอมเมนต์', () => {
  const sql = fbNetworkClearSql();
  assert.equal(FB_NETWORK_PAUSE_MINUTES, 30);
  assert.match(sql, /FROM post_run_queue/);
  assert.match(sql, /FROM collect_run_queue/);
  assert.match(sql, /INTERVAL '30 minutes'/);
  assert.match(sql, /ORDER BY x\.finished_at DESC/);
  assert.match(sql, /ERR_\(\?:CERT_/);
  assert.doesNotMatch(sql, /\\b/); // Postgres ใช้ \y เป็นขอบคำ
});

test('ตัวหยิบงานโพสต์และเก็บคอมเมนต์ใส่ตัวพัก · ไม่มีการล็อกเวลางาน', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/db.js'), 'utf8');
  const body = (name) => {
    const a = src.indexOf(`async function ${name}(`);
    return src.slice(a, src.indexOf('\nasync function ', a + 10));
  };
  assert.match(body('claimNextPostRunJob'), /AND \$\{fbNetworkClearSql\(\)\}/);
  assert.match(body('claimNextCollectRunJob'), /AND \$\{fbNetworkClearSql\(\)\}/);
  assert.doesNotMatch(src, /isFbWorkDay|fbWorkHours/);
});
