const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyComment,
  contactFromCaption,
  buildAutoReply,
  requestNoFromJobId,
  commentKey,
  saveComments,
  pendingReplies,
} = require('../server/comment-leads');

const caption = 'รับสมัครพนักงานขับรถ Valet parking\n💰 รายได้ 12,500++\nโทรติดต่อ : 0613866408 (คุณหมิว)\nหรือสมัครงานได้ที่ : https://jarvis.example/apply/p/4hpb57s';

test('classifyComment sorts phone, interest, question and other', () => {
  assert.equal(classifyComment('สนใจค่ะ 089-123-4567'), 'phone');
  assert.equal(classifyComment('สนใจค่ะ'), 'interest');
  assert.equal(classifyComment('สนใจ'), 'interest');
  assert.equal(classifyComment('.'), 'interest');
  assert.equal(classifyComment('เงินเดือนเท่าไหร่คะ'), 'question');
  assert.equal(classifyComment('รับผู้หญิงไหมคะ'), 'question');
  assert.equal(classifyComment('อายุ 52 สมัครได้ป่าว'), 'question');
  assert.equal(classifyComment('เคยขับรถผู้บริหารมา 10 ปี มีใบขับขี่ท 2'), 'other');
  // อ่านข้อความไม่ได้ (สติกเกอร์ หรือจับผิดจุด) ต้องไม่ได้คำตอบอัตโนมัติ
  assert.equal(classifyComment(''), 'other');
  assert.equal(classifyComment('   '), 'other');
});

test('คอมเมนต์ด่า/กล่าวหาว่าหลอก = abusive (บอทไม่ตอบ) · คำปกติที่มีคำซ้อนไม่โดน (14 ธ.ค. 2569)', () => {
  for (const t of ['หลอกลวงชัด ๆ', 'มิจฉาชีพ', 'ไอ้ควาย', 'แม่งเอ้ย', 'กูไม่เชื่อ', 'scam']) assert.equal(classifyComment(t), 'abusive', t);
  assert.equal(classifyComment('อยู่บ้านใกล้ สนใจครับ'), 'other');
  assert.equal(classifyComment('กู้ยืมได้ไหม'), 'question');
  assert.equal(classifyComment('สัดส่วนงานเป็นยังไง'), 'question');
  assert.equal(classifyComment('ไกลห่างกี่กิโล'), 'question');
  assert.equal(buildAutoReply({ kind: 'abusive', name: 'A', caption }), null);
});

test('contactFromCaption picks the apply link, phone and contact name', () => {
  assert.deepEqual(contactFromCaption(caption), {
    link: 'https://jarvis.example/apply/p/4hpb57s',
    phone: '0613866408',
    contactName: 'คุณหมิว',
  });
});

test('buildAutoReply ตอบทุกแบบพร้อมลิงก์สมัคร · คำถาม/อื่น ไม่มีลิงก์หรืออ่านข้อความไม่ได้ = ให้คนตอบ', () => {
  const interest = buildAutoReply({ kind: 'interest', name: 'Somchai Jaidee', caption, position: 'พนักงานขับรถ Valet parking' });
  assert.match(interest, /คุณSomchai/);
  assert.match(interest, /https:\/\/jarvis\.example\/apply\/p\/4hpb57s/);
  assert.match(interest, /0613866408 \(คุณหมิว\)/);
  const phone = buildAutoReply({ kind: 'phone', name: 'A B', caption });
  assert.match(phone, /ได้รับเบอร์แล้ว/);
  assert.match(phone, /กรอกชื่อ-นามสกุล อายุ ที่อยู่ ที่ https:\/\/jarvis\.example\/apply\/p\/4hpb57s/);
  assert.match(buildAutoReply({ kind: 'phone', name: 'A B' }), /^ขอบคุณ คุณA ได้รับเบอร์แล้ว|ได้รับเบอร์แล้ว/);
  assert.doesNotMatch(buildAutoReply({ kind: 'phone', name: 'A B' }), /กรอกชื่อ/);
  assert.match(buildAutoReply({ kind: 'question', name: 'A', caption, text: 'รับผู้หญิงไหม' }), /สมัครได้ที่ https:/);
  assert.match(buildAutoReply({ kind: 'other', name: 'A', caption, text: 'เคยทำมา 5 ปี' }), /กรอกชื่อ-นามสกุล อายุ ที่อยู่/);
  assert.equal(buildAutoReply({ kind: 'question', name: 'A', caption: 'ไม่มีลิงก์' }), null);
  assert.equal(buildAutoReply({ kind: 'other', name: 'A', caption, text: '' }), null);
});

test('requestNoFromJobId and commentKey', () => {
  assert.equal(requestNoFromJobId('jv-lbm6903001-r2'), 'LBM6903001');
  assert.equal(requestNoFromJobId('jv-opl6910006'), 'OPL6910006');
  assert.equal(requestNoFromJobId('mrunpulc7nar4gr2z19'), null);
  assert.equal(commentKey({ commentUrl: 'https://www.facebook.com/groups/1/posts/2/?comment_id=987654321' }, 'p'), 'fb:987654321');
  assert.match(commentKey({ name: 'A', text: 'สนใจ' }, 'p'), /^h:[0-9a-f]{40}$/);
});

test('saveComments ตอบคำถามด้วยลิงก์สมัคร และจัดคิวคำตอบ', async () => {
  const rows = [];
  const db = {
    async query(sql, params) {
      if (sql.startsWith('INSERT')) {
        const [id, key, , , , , requestNo, postLink, , name, , text, phone, kind, needsHuman, reply, source] = params;
        if (!rows.find((r) => r.comment_key === key)) {
          rows.push({ id, comment_key: key, request_no: requestNo, post_link: postLink, commenter_name: name, comment_text: text, phone, kind, needs_human: needsHuman, reply_text: reply, reply_source: source, replied_at: null, reply_error: null });
        }
        return { rows: [] };
      }
      if (sql.includes('comment_reply_templates')) return { rows: [] };
      return { rows: rows.filter((r) => r.post_link === params[0]) };
    },
  };
  const post = { post_log_id: 'pl1', post_link: 'https://fb/p/1', job_id: 'jv-lbm6903001-r2', caption, position: 'พนักงานขับรถ' };
  const out = await saveComments(db, post, [
    { name: 'Somchai J', text: 'สนใจครับ' },
    { name: 'Malee K', text: 'รับผู้หญิงไหมคะ' },
    { name: 'Dang P', text: 'สนใจ 0812345678' },
    { name: 'Somchai J', text: 'สนใจครับ' },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].request_no, 'LBM6903001');
  assert.equal(out.find((r) => r.commenter_name === 'Malee K').needs_human, false);
  assert.match(out.find((r) => r.commenter_name === 'Malee K').reply_text, /สมัครได้ที่ https:/);
  assert.equal(out.find((r) => r.commenter_name === 'Dang P').phone, '0812345678');
  assert.equal(pendingReplies(out).length, 3);
});

test('saveComments uses the wording the team saved, and an empty wording leaves it for a person', async () => {
  const rows = [];
  const db = {
    async query(sql, params) {
      if (sql.includes('comment_reply_templates')) {
        return { rows: [{ kind: 'phone', body: 'รับเบอร์ {ชื่อ} แล้วนะคะ' }, { kind: 'interest', body: '' }] };
      }
      if (sql.startsWith('INSERT')) {
        const [id, key, , , , , , postLink, , name, , text, phone, kind, needsHuman, reply, source] = params;
        rows.push({ id, comment_key: key, post_link: postLink, commenter_name: name, comment_text: text, phone, kind, needs_human: needsHuman, reply_text: reply, reply_source: source });
        return { rows: [] };
      }
      return { rows: rows.filter((r) => r.post_link === params[0]) };
    },
  };
  const out = await saveComments(db, { post_log_id: 'pl2', post_link: 'https://fb/p/2', caption }, [
    { name: 'Dang P', text: '0812345678' },
    { name: 'Somchai J', text: 'สนใจครับ' },
  ]);
  const phoneRow = out.find((r) => r.kind === 'phone');
  assert.equal(phoneRow.reply_text, 'รับเบอร์ คุณDang แล้วนะคะ');
  assert.equal(phoneRow.needs_human, false);
  const interestRow = out.find((r) => r.kind === 'interest');
  assert.equal(interestRow.reply_text, null);
  assert.equal(interestRow.needs_human, true);
});

// 16 ธ.ค. 2569: Facebook ใส่ "·" กับวันเวลาเต็มมากับทุกคอมเมนต์ · คอมเมนต์สติกเกอร์เลยมี "ข้อความ" แล้วบอทตอบไปทั้งที่ไม่รู้ว่าเขาส่งอะไร
test('cleanCommentText ตัดจุดคั่นและวันเวลาเต็มที่ไม่ใช่ข้อความของคนคอมเมนต์', () => {
  const { cleanCommentText } = require('../server/comment-leads');
  assert.equal(cleanCommentText('·\nวันอังคารที่ 15 ธันวาคม 2026 เวลา 08:13 น.\nสนใจค่ะ'), 'สนใจค่ะ');
  assert.equal(cleanCommentText('·\nวันพุธที่ 9 ธันวาคม 2026 เวลา 16:17 น.'), '');
  assert.equal(cleanCommentText('·\nWednesday, December 9, 2026 at 4:17 PM\nInterested'), 'Interested');
  assert.equal(cleanCommentText('ว่างวันพุธที่ 9 ครับ'), 'ว่างวันพุธที่ 9 ครับ', 'ข้อความจริงที่มีคำว่าวันต้องอยู่ครบ');
  assert.equal(classifyComment(cleanCommentText('·\nวันพุธที่ 9 ธันวาคม 2026 เวลา 16:17 น.')), 'other');
  assert.equal(
    buildAutoReply({ kind: 'other', name: 'A B', caption, text: cleanCommentText('·\nวันพุธที่ 9 ธันวาคม 2026 เวลา 16:17 น.') }),
    null,
    'สติกเกอร์/รูป: ไม่ตอบเอง ให้คนดู',
  );
});

test('คอมเมนต์แบบไม่ระบุตัวตน: ตอบโดยไม่ใส่ชื่อแทนของ Facebook', () => {
  for (const name of ['ผู้มีส่วนร่วมที่ไม่ระบุตัวตน', 'สมาชิกที่ไม่ระบุตัวตน', 'Anonymous participant']) {
    const reply = buildAutoReply({ kind: 'interest', name, caption, position: 'พนักงานขับรถ' });
    assert.doesNotMatch(reply, /ไม่ระบุตัวตน|Anonymous|คุณ\s/i, name);
    assert.match(reply, /^สวัสดีค่ะ/);
  }
  assert.match(buildAutoReply({ kind: 'interest', name: 'Somchai Jaidee', caption }), /คุณSomchai/);
});

test('saveComments เก็บข้อความที่ตัดวันเวลาแล้ว และคอมเมนต์สติกเกอร์ไม่ได้คำตอบอัตโนมัติ', async () => {
  const calls = [];
  const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; } };
  await saveComments(db, { post_log_id: 'p1', post_link: 'https://facebook.com/groups/1/posts/2', caption }, [
    { name: 'ผู้มีส่วนร่วมที่ไม่ระบุตัวตน', text: '·\nวันพุธที่ 9 ธันวาคม 2026 เวลา 16:17 น.', commentUrl: 'https://facebook.com/x?comment_id=111' },
    { name: 'A B', text: '·\nวันอังคารที่ 15 ธันวาคม 2026 เวลา 08:13 น.\nสนใจค่ะ', commentUrl: 'https://facebook.com/x?comment_id=222' },
  ]);
  const inserts = calls.filter((c) => /INSERT INTO comment_leads/.test(c.sql));
  assert.equal(inserts.length, 2);
  assert.match(inserts[0].sql, /comment_text = EXCLUDED\.comment_text/);
  const [sticker, interest] = inserts.map((c) => c.params);
  assert.equal(sticker[11], '');
  assert.equal(sticker[15], null, 'สติกเกอร์ไม่ตอบเอง');
  assert.equal(sticker[14], true, 'รอคนดู');
  assert.equal(interest[11], 'สนใจค่ะ');
  assert.equal(interest[13], 'interest');
});
