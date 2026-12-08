const test = require('node:test');
const assert = require('node:assert/strict');
const { jarvisImageUrl, postModeIssue, imageRefFor, isImageOnly, shortTextFor, captionToCommentFor, noApplyLink, linkMatchHint } = require('../server/jarvis-post-image');

// รูปแนบโพสต์จาก Jarvis (17 พ.ย. 2569) — รับเฉพาะลิงก์ https ของ Jarvis · ไม่มีรูป = ไม่โพสต์
const ID = '3f6c1a52-8d4e-4b7a-9c21-5e0f7b9d2a10';
const OK = `https://jarvis.siamrajathanee.dev/api/public/post-image?id=${ID}`;

test('รับเฉพาะลิงก์รูปของ Jarvis', () => {
  assert.equal(jarvisImageUrl(OK), OK);
  assert.equal(jarvisImageUrl(OK.replace('https:', 'http:')), null);
  assert.equal(jarvisImageUrl(`https://evil.example.com/api/public/post-image?id=${ID}`), null);
  assert.equal(jarvisImageUrl('https://jarvis.siamrajathanee.dev/api/public/post-image?id=../x'), null);
  assert.equal(jarvisImageUrl('https://jarvis.siamrajathanee.dev/other?id=' + ID), null);
  assert.equal(jarvisImageUrl(null), null);
  assert.equal(jarvisImageUrl(`https://test.jarvis.dev/api/public/post-image?id=${ID}`, { JARVIS_IMAGE_HOSTS: 'test.jarvis.dev' }), `https://test.jarvis.dev/api/public/post-image?id=${ID}`);
});

test('แบบโพสต์: ข้อความล้วนผ่าน · มีรูปต้องแนบรูป', () => {
  assert.equal(postModeIssue('caption_only', null), null);
  assert.equal(postModeIssue(undefined, null), null);
  assert.equal(postModeIssue('caption_image', OK), null);
  assert.match(postModeIssue('caption_image', null), /ยังไม่ได้แนบรูป/);
  assert.equal(postModeIssue('image_only', OK), null);
  assert.match(postModeIssue('image_only', null), /ยังไม่ได้แนบรูป/);
  assert.match(postModeIssue('weird', OK), /ไม่รู้จัก/);
});

test('image_ref เก็บเฉพาะแบบที่มีรูป · รูปอย่างเดียวไม่มีข้อความ', () => {
  assert.equal(imageRefFor('caption_image', OK), OK);
  assert.equal(imageRefFor('image_only', OK), OK);
  assert.equal(imageRefFor('caption_only', OK), null);
  assert.equal(isImageOnly('image_only'), true);
  assert.equal(isImageOnly('caption_image'), false);
});

test('ข้อความสั้น + คอมเมนต์ (Jarvis 8 ธ.ค. 2569): แนบรูปหรือไม่ก็ได้ · มีรูปเก็บรูป · ข้อความสั้นใช้เฉพาะแบบนี้ ไม่เกิน 130 ตัว', () => {
  assert.equal(postModeIssue('short_comment', OK), null);
  assert.equal(postModeIssue('short_comment', null), null);
  assert.equal(imageRefFor('short_comment', OK), OK);
  assert.equal(imageRefFor('short_comment', null), null);
  assert.equal(isImageOnly('short_comment'), false);
  const short = 'รับสมัครพนักงานรับรถจอด รายได้ 18,200++ บาท/เดือน โซนลาดพร้าว โทร 0900000000 (คุณทดสอบ)';
  assert.equal(shortTextFor('short_comment', `  ${short}  `), short);
  assert.equal(shortTextFor('caption_image', short), null);
  assert.equal(shortTextFor('short_comment', '   '), null);
  assert.equal(shortTextFor('short_comment', undefined), null);
  assert.equal(shortTextFor('short_comment', 'ก'.repeat(200)).length, 130);
});

test('ข้อความที่ใช้หาลิงก์ = ข้อความในตัวโพสต์จริง (8 ธ.ค. 2569)', () => {
  const short = 'รับสมัครพนักงานรับรถจอด รายได้ 18,200++ บาท/เดือน โทร 0900000000 (คุณทดสอบ)';
  const full = 'รับสมัครพนักงานรับรถจอด\nรายได้ 18,200++ บาท/เดือน\nสมัครงานได้ที่ : https://jarvis.example/apply/p/abc';
  // ข้อความสั้น + คอมเมนต์: ในโพสต์มีแค่ข้อความสั้น
  assert.deepEqual(linkMatchHint({ caption: full, post_text: short, image_ref: OK }), { caption: short, imageOnly: false });
  // รูปอย่างเดียว: ไม่มีข้อความ มีรูป
  assert.deepEqual(linkMatchHint({ caption: '', post_text: null, image_ref: OK }), { caption: '', imageOnly: true });
  // แบบเดิม: แคปชันเต็ม
  assert.deepEqual(linkMatchHint({ caption: full, post_text: null, image_ref: null }), { caption: full, imageOnly: false });
  // ไม่มีอะไรเลย ไม่นับว่ารูปอย่างเดียว
  assert.deepEqual(linkMatchHint({ caption: '', post_text: '', image_ref: '' }), { caption: '', imageOnly: false });
});

test('รูป + คอมเมนต์ (Jarvis 8 ธ.ค. 2569): ต้องมีรูป · แคปชันไปคอมเมนต์ · หาลิงก์แบบรูปอย่างเดียว', () => {
  assert.equal(postModeIssue('image_comment', OK), null);
  assert.match(postModeIssue('image_comment', null), /รูป \+ คอมเมนต์.*ยังไม่ได้แนบรูป/);
  assert.equal(imageRefFor('image_comment', OK), OK);
  assert.equal(captionToCommentFor('image_comment'), true);
  assert.equal(captionToCommentFor('short_comment'), false);
  assert.equal(captionToCommentFor('caption_image'), false);
  assert.equal(noApplyLink('image_comment'), false);
  assert.equal(shortTextFor('image_comment', 'x'), null);
  const full = 'รับสมัครพนักงาน\nสมัครงานได้ที่ : https://jarvis.example/apply/p/abc';
  assert.deepEqual(linkMatchHint({ caption: full, post_text: null, image_ref: OK, caption_to_comment: true }), { caption: '', imageOnly: true });
});

test('ข้อความสั้นอย่างเดียว (Jarvis 8 ธ.ค. 2569): รูปไม่บังคับ · ไม่มีลิงก์สมัครในโพสต์ · ไม่คอมเมนต์', () => {
  assert.equal(postModeIssue('short_only', null), null);
  assert.equal(postModeIssue('short_only', OK), null);
  assert.equal(imageRefFor('short_only', OK), OK);
  assert.equal(imageRefFor('short_only', null), null);
  assert.equal(noApplyLink('short_only'), true);
  assert.equal(noApplyLink('image_only'), true);
  assert.equal(noApplyLink('caption_only'), false);
  assert.equal(captionToCommentFor('short_only'), false);
  assert.equal(shortTextFor('short_only', 'x'), null);
  assert.equal(isImageOnly('short_only'), false);
});
