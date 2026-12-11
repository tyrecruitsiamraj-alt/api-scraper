const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { backgroundBlockReason, pickBackgroundSwatch, describeLabels } = require('../server/post-background');

// 11 ธ.ค. 2569: ใบ PEO6911004 เลือกพื้นแดง (2) แต่โพสต์ขึ้นเป็นข้อความเปล่า — ห้ามโพสต์เปล่าเงียบ ๆ

test('ปุ่มสีที่มีเลขท้ายชื่อ ใช้เลขนั้น', () => {
  const labels = ['ปิด', 'ซ่อนตัวเลือกพื้นหลัง', 'พื้นหลังสีม่วงทึบ, พื้นหลัง 1', 'พื้นหลังสีแดงทึบ, พื้นหลัง 2', 'พื้นหลังสีดำทึบ, พื้นหลัง 3'];
  assert.equal(pickBackgroundSwatch(labels, 2), 3);
  assert.equal(pickBackgroundSwatch(['Background 1', 'Background 2'], 2), 1);
});

test('ปุ่มสีไม่มีเลข นับตามลำดับ ข้ามปุ่มไม่มีพื้นหลัง ปุ่มเปิดแถบ และชิ้นที่มองไม่เห็น', () => {
  const labels = ['แสดงตัวเลือกพื้นหลัง', 'ไม่มีพื้นหลัง', '', 'พื้นหลังสีม่วง', 'พื้นหลังสีแดง', 'พื้นหลังสีดำ', 'อีโมจิ'];
  assert.equal(pickBackgroundSwatch(labels, 1), 3);
  assert.equal(pickBackgroundSwatch(labels, 2), 4);
  assert.equal(pickBackgroundSwatch(labels, 3), 5);
});

test('หาไม่เจอ = -1 (ตัวโพสต์ต้องไม่โพสต์)', () => {
  assert.equal(pickBackgroundSwatch(['แสดงตัวเลือกพื้นหลัง', 'อีโมจิ', 'แท็กเพื่อน'], 2), -1);
  assert.equal(pickBackgroundSwatch(['พื้นหลังสีม่วง'], 2), -1);
  assert.equal(pickBackgroundSwatch(['พื้นหลังสีม่วง'], 0), -1);
  assert.equal(pickBackgroundSwatch([], 2), -1);
});

test('เงื่อนไขที่ Facebook ไม่รับพื้นหลัง บอกเหตุ ไม่ใช่ข้ามเงียบ', () => {
  assert.equal(backgroundBlockReason({ bg: null, imageAttached: false, text: 'x' }), null);
  assert.equal(backgroundBlockReason({ bg: 2, imageAttached: false, text: 'รับสมัครพนักงานขับรถ' }), null);
  assert.match(backgroundBlockReason({ bg: 2, imageAttached: true, text: 'x' }), /แนบรูป/);
  assert.match(backgroundBlockReason({ bg: 2, imageAttached: false, text: '  ' }), /ไม่มีข้อความ/);
  assert.match(backgroundBlockReason({ bg: 2, imageAttached: false, text: 'ก'.repeat(131) }), /131 ตัว เกิน 130/);
  assert.equal(backgroundBlockReason({ bg: 2, imageAttached: false, text: 'ก'.repeat(130) }), null);
});

test('ชื่อปุ่มที่ส่งกลับพร้อมเหตุ ย่อและไม่ซ้ำ', () => {
  assert.equal(describeLabels(['a', 'a', '', 'b']), 'a | b');
  assert.equal(describeLabels([]), 'ไม่มี');
});

test('ตัวโพสต์: ใส่พื้นหลังไม่ได้ = ปิดหน้าโพสต์และคืน false ก่อนถึงปุ่มโพสต์ ไม่โพสต์ข้อความเปล่า', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/helpers/postToGroup.ts'), 'utf8');
  const start = src.indexOf('if (postItem.post_bg) {');
  const postBtn = src.indexOf('const postBtn = composerDialog.locator(POST_BTN_IN_DIALOG_SEL)');
  assert.ok(start > 0 && postBtn > start);
  const block = src.slice(start, postBtn);
  assert.match(block, /options\.skipReason = /);
  assert.match(block, /discardComposer\(/);
  assert.match(block, /return false;/);
  assert.doesNotMatch(block, /โพสต์ข้อความไม่มีพื้นหลัง/);
  // เช็กว่าสีขึ้นจริงก่อนไปต่อ
  assert.match(src, /after === before\) return `กดพื้นหลังลำดับ/);
});

test('รอบโพสต์: ไม่ได้โพสต์เพราะพื้นหลัง จดเหตุ ไม่นับว่าบัญชีโดนจำกัด', () => {
  const src = fs.readFileSync(path.join(__dirname, 'postAll.spec.ts'), 'utf8');
  const i = src.indexOf('} else if (skipReason) {');
  assert.ok(i > 0);
  const block = src.slice(i, src.indexOf('} else {', i));
  assert.match(block, /kind: 'post_bg_failed'/);
  assert.doesNotMatch(block, /failStreak/);
});

// คอมเมนต์ใต้โพสต์ (11 ธ.ค. 2569): ช่องมีอยู่จริงแต่ตัวโพสต์เช็กทันทีไม่รอ · ชื่อปุ่มจริง "แสดงความคิดเห็นต่อโพสต์ของ <ชื่อ>"
test('ตัวหาช่องคอมเมนต์รอให้ช่องโผล่จริง ไม่ใช้ isVisible({timeout}) ที่ไม่รอ และรู้จักชื่อปุ่มจริง', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/helpers/commentCaption.ts'), 'utf8');
  const fn = src.slice(src.indexOf('async function findCommentBox'), src.indexOf('export async function commentCaptionOnPost'));
  assert.doesNotMatch(fn, /isVisible\(\{ timeout/);
  assert.match(src, /waitFor\(\{ state: 'visible', timeout: ms \}\)/);
  const m = src.match(/const COMMENT_BUTTON_NAME = (\/.*\/i);/);
  const re = eval(m[1]);
  assert.ok(re.test('แสดงความคิดเห็นต่อโพสต์ของ Rand Mize'));
  assert.ok(re.test('แสดงความคิดเห็น'));
  assert.ok(!re.test('แสดงความคิดเห็นด้วย GIF'));
  assert.ok(!re.test('แสดงความคิดเห็นด้วยสติกเกอร์'));
});

test('คอมเมนต์ทันทีหลังโพสต์: ยังไม่ได้กดส่ง = เปิดโพสต์ใหม่แล้วลองอีกครั้ง · กดส่งแล้วไม่ลองซ้ำ', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/helpers/postToGroup.ts'), 'utf8');
  const fn = src.slice(src.indexOf('async function commentCaptionRightAway'), src.indexOf('export async function postToGroup'));
  assert.match(fn, /if \(!r\.posted\) \{[\s\S]*page\.goto\(row\.post_link[\s\S]*r = await commentCaptionOnPost/);
  assert.equal((fn.match(/commentCaptionOnPost\(/g) || []).length, 2);
});
