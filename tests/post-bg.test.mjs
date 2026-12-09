import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { postBgFor } = require('../autopost/server/jarvis-post-image.js');

// พื้นหลังสีของโพสต์ข้อความสั้น (Jarvis 9 ธ.ค. 2569) — ลำดับ 1–8 ในหน้าสร้างโพสต์ Facebook
test('ข้อความสั้นไม่มีรูป เก็บลำดับพื้นหลัง', () => {
  assert.equal(postBgFor('short_comment', 2, null), 2);
  assert.equal(postBgFor('short_only', '3', null), 3);
});

test('มีรูป / แบบอื่น / ค่าเพี้ยน = ไม่มีพื้นหลัง', () => {
  assert.equal(postBgFor('short_comment', 2, 'https://example.test/a.jpg'), null);
  assert.equal(postBgFor('caption_only', 2, null), null);
  assert.equal(postBgFor('image_comment', 2, null), null);
  assert.equal(postBgFor('short_comment', 0, null), null);
  assert.equal(postBgFor('short_comment', 9, null), null);
  assert.equal(postBgFor('short_comment', 1.5, null), null);
  assert.equal(postBgFor('short_comment', undefined, null), null);
  assert.equal(postBgFor('short_comment', 'แดง', null), null);
});
