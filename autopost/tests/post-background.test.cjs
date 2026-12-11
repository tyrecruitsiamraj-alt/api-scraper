const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { backgroundBlockReason, pickBackgroundSwatch, describeLabels, BG_TOGGLE_RE } = require('../server/post-background');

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
  const start = src.indexOf('const skipForBackground = async');
  const postBtn = src.indexOf('const postBtn = composerDialog.locator(POST_BTN_IN_DIALOG_SEL)');
  assert.ok(start > 0 && postBtn > start);
  const helper = src.slice(start, src.indexOf('let bgPlainLook', start));
  assert.match(helper, /options\.skipReason = /);
  assert.match(helper, /discardComposer\(/);
  assert.match(helper, /return false;/);
  const block = src.slice(start, postBtn);
  // ทุกทางที่ใส่สีไม่ได้ (ถูกกัน · กดไม่ได้ · สีหลุดหลังวาง) ออกผ่าน skipForBackground
  assert.equal((block.match(/return await skipForBackground\(/g) || []).length, 3);
  assert.doesNotMatch(block, /โพสต์ข้อความไม่มีพื้นหลัง/);
  // เช็กว่าสีขึ้นจริงก่อนไปต่อ
  assert.match(src, /after === before\) return fail\(`กดพื้นหลังลำดับ/);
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

// 11 ธ.ค. 2569 ลองจริงครั้งแรก (OPL6910100): ช่องว่างมีปุ่ม "แสดงตัวเลือกพื้นหลัง" แต่หลังวางข้อความ 4 บรรทัดปุ่มหาย
test('เลือกพื้นหลังตอนช่องยังว่าง ก่อนวางข้อความ แล้วเช็กว่าสีไม่หลุดหลังวาง', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/helpers/postToGroup.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function postToGroup'));
  const apply = fn.indexOf('await applyPostBackground(');
  const paste = fn.indexOf('await pasteCaption(');
  const recheck = fn.indexOf('วางข้อความแล้วพื้นหลังหลุด');
  const postBtn = fn.indexOf('POST_BTN_IN_DIALOG_SEL');
  assert.ok(apply > 0 && paste > 0 && apply < paste, 'ต้องเลือกพื้นหลังก่อนวางข้อความ');
  assert.ok(recheck > paste && recheck < postBtn, 'ต้องเช็กพื้นหลังอีกครั้งหลังวางข้อความ ก่อนหาปุ่มโพสต์');
});

test('ชื่อปุ่มสีจริงจากหน้าสร้างโพสต์ (11 ธ.ค. 2569) เลือกได้ตรงลำดับ', () => {
  const labels = ['สร้างโพสต์', 'สร้างโพสต์สาธารณะ...', 'ซ่อนตัวเลือกพื้นหลัง', 'เลือกพื้นหลัง', 'ไม่มีพื้นหลัง',
    'สีม่วงทึบ พื้นหลัง 1', 'สีแดงทึบ พื้นหลัง 2', 'สีดำทึบ พื้นหลัง 3', 'ไล่สีแดงฟ้า พื้นหลัง 4',
    'ไล่ระดับสี, ม่วงอมแดง พื้นหลัง 5', 'ไล่ระดับสีเหลือง ส้ม และชมพู พื้นหลัง 6', 'ไล่ระดับสี, สีเทาดำ พื้นหลัง 7',
    'รูปทรงเรขาคณิตหลากสีสันบนพื้นหลังสีม่วงเข้ม พื้นหลัง 8', 'ตัวเลือกพื้นหลัง', 'อีโมจิ'];
  for (let n = 1; n <= 7; n++) assert.match(labels[pickBackgroundSwatch(labels, n)], new RegExp(`พื้นหลัง ${n}$`));
  // ปุ่มเปิดแถบตอนช่องว่าง
  assert.ok(BG_TOGGLE_RE.test('แสดงตัวเลือกพื้นหลัง'));
});

// 11 ธ.ค. 2569 OPL6910100: ข้อความ 114 ตัวถูกเติมคำปิดท้ายต่อกลุ่มเป็น 133 ตัว ใบพื้นหลังสีถูกตีกลับ
// เจ้าของ: "สั่งอะไรมาก็ไม่ต้องเปลี่ยนคำ" → ถอดการเปลี่ยนคำต่อกลุ่มออกทั้งหมด
test('ข้อความที่สั่งมาโพสต์ตามนั้น ไม่มีการเปลี่ยน/เติมคำต่อกลุ่ม', () => {
  const dir = path.join(__dirname, '../src/helpers');
  assert.equal(fs.existsSync(path.join(dir, 'captionVariation.ts')), false);
  for (const f of ['postToGroup.ts', 'postToGroupWorker.ts']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(src, /varyCaption|captionVariation/, f);
  }
  const worker = fs.readFileSync(path.join(dir, 'postToGroupWorker.ts'), 'utf8');
  assert.match(worker, /const caption = post_content\.caption;/);
});
