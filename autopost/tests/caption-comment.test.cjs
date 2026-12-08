const test = require('node:test');
const assert = require('node:assert/strict');
const {
  captionInCommentOn,
  splitCaption,
  pendingCaptionComment,
  markCaptionComment,
  latestCaptionPost,
} = require('../server/caption-comment');

// แคปชันหน้าตาเหมือนของจริง (มีลิงก์สมัคร + เบอร์ + ขึ้นบรรทัด)
const caption = 'รับสมัครพนักงานขับรถผู้บริหาร\n💰 รายได้ 18,000++\nโทร 0613866408 (คุณหมิว)\n👉 หรือสมัครงานได้ที่: https://jarvis.example/apply/p/4hpb57s';

/** ฐานปลอม: จด SQL + ค่า และคืนแถวที่กำหนด */
function fakeDb(rows = []) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows };
    },
  };
}

test('สวิตช์รายบัญชี: เปิดเฉพาะค่า true · ยังไม่มีคอลัมน์ = ปิด', () => {
  assert.equal(captionInCommentOn({ caption_in_comment: true }), true);
  assert.equal(captionInCommentOn({ caption_in_comment: 't' }), true);
  assert.equal(captionInCommentOn({ caption_in_comment: false }), false);
  assert.equal(captionInCommentOn({}), false);
  assert.equal(captionInCommentOn(null), false);
});

test('แยกแคปชัน: เปิด + แนบรูปได้ + มีแคปชัน = โพสต์ว่าง แคปชันไปคอมเมนต์', () => {
  assert.deepEqual(splitCaption({ enabled: true, imageAttached: true, caption }), { postText: '', commentText: caption });
});

test('แนบรูปไม่ได้ / ไม่มีแคปชัน / ปิดสวิตช์ = โพสต์แบบเดิม (ห้ามโพสต์ว่าง)', () => {
  assert.deepEqual(splitCaption({ enabled: true, imageAttached: false, caption }), { postText: caption, commentText: '' });
  assert.deepEqual(splitCaption({ enabled: true, imageAttached: true, caption: '   ' }), { postText: '   ', commentText: '' });
  assert.deepEqual(splitCaption({ enabled: false, imageAttached: true, caption }), { postText: caption, commentText: '' });
});

test('แคปชันที่รอคอมเมนต์: คืนข้อความ · ยังไม่มีคอลัมน์ = null', async () => {
  const db = fakeDb([{ caption_comment: caption }]);
  assert.equal(await pendingCaptionComment(db, 'mi3k2p9f4a1b2c3d4e5f'), caption);
  assert.match(db.calls[0].sql, /caption_commented_at IS NULL/);
  assert.deepEqual(db.calls[0].params, ['mi3k2p9f4a1b2c3d4e5f']);
  const missing = { async query() { const e = new Error('column does not exist'); e.code = '42703'; throw e; } };
  assert.equal(await pendingCaptionComment(missing, 'mi3k2p9f4a1b2c3d4e5f'), null);
  assert.equal(await pendingCaptionComment(fakeDb(), null), null);
});

test('กดส่งแล้ว = จดว่าคอมเมนต์แล้ว (ไม่ลองซ้ำ) · ยังไม่ได้ส่ง = จดเหตุอย่างเดียว', async () => {
  const db = fakeDb();
  await markCaptionComment(db, { postLogId: 'mi3k2p9f4a1b2c3d4e5f' }, { posted: true, note: null });
  assert.match(db.calls[0].sql, /SET caption_commented_at = now\(\), caption_comment_error = \$1 WHERE id = \$2 AND caption_commented_at IS NULL/);
  assert.deepEqual(db.calls[0].params, [null, 'mi3k2p9f4a1b2c3d4e5f']);

  await markCaptionComment(db, { postLogId: 'mi3k2p9f4a1b2c3d4e5f' }, { posted: false, note: 'ไม่เจอช่องคอมเมนต์ใต้โพสต์' });
  assert.doesNotMatch(db.calls[1].sql, /caption_commented_at = now/);
  assert.deepEqual(db.calls[1].params, ['ไม่เจอช่องคอมเมนต์ใต้โพสต์', 'mi3k2p9f4a1b2c3d4e5f']);
});

test('หาแถวโพสต์ล่าสุดของบัญชี+กลุ่ม+งาน ที่ยังรอคอมเมนต์', async () => {
  const row = { id: 'mi3k2p9f4a1b2c3d4e5f', post_link: 'https://www.facebook.com/groups/123456789012345/posts/987654321098765/', post_status: 'อนุมัติเเล้ว' };
  const db = fakeDb([row]);
  assert.deepEqual(await latestCaptionPost(db, { userId: 'u_8k2m', groupId: '123456789012345', jobId: 'jv-lbm6909002' }), row);
  assert.deepEqual(db.calls[0].params, ['u_8k2m', '123456789012345', 'jv-lbm6909002']);
  assert.equal(await latestCaptionPost(fakeDb([row]), { userId: '', groupId: '123456789012345' }), null);
});

test('ใบสั่งข้อความสั้น + คอมเมนต์: ข้อความสั้นในโพสต์ (มีรูปหรือไม่ก็ได้) แคปชันเต็มไปคอมเมนต์ · เครื่องคอมเมนต์ไม่ได้ = แคปชันเต็มในโพสต์', () => {
  const short = 'รับสมัครพนักงานขับรถผู้บริหาร รายได้ 18,000++ บาท/เดือน โทร 0900000000 (คุณทดสอบ)';
  assert.deepEqual(splitCaption({ enabled: true, imageAttached: true, caption, shortText: short }), { postText: short, commentText: caption });
  assert.deepEqual(splitCaption({ enabled: true, imageAttached: false, caption, shortText: short }), { postText: short, commentText: caption });
  assert.deepEqual(splitCaption({ enabled: false, imageAttached: true, caption, shortText: short }), { postText: caption, commentText: '' });
});
