import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pageIdFromInput } from '../src/core/fb-page-id.js';

// 15 ธ.ค. 2569 เจ้าของ: เพจ "หาพนักงานขับรถ" ลงทุกวันผ่าน Autopost แทนงานตั้งเวลา (เปลือง token)
test('ช่องโพสต์ในนามเพจ อ่านเลขเพจจากเลขล้วนหรือลิงก์ id= · ว่าง = เลิก · ลิงก์ชื่อเพจใช้ไม่ได้', () => {
  assert.equal(pageIdFromInput('61500000000001'), '61500000000001');
  assert.equal(pageIdFromInput(' https://www.facebook.com/profile.php?id=61500000000001 '), '61500000000001');
  assert.equal(pageIdFromInput('https://www.facebook.com/profile.php?id=61500000000001&sk=about'), '61500000000001');
  assert.equal(pageIdFromInput(''), '');
  assert.equal(pageIdFromInput(null), '');
  assert.equal(pageIdFromInput('https://www.facebook.com/somepage'), null);
  assert.equal(pageIdFromInput('abc'), null);
});

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('ลงในนามตัวเองก่อนจนครบเพดาน แล้วสลับเป็นเพจ · สลับไม่ติดหยุด ไม่ลงในนามตัวเองเกิน', () => {
  const post = read('../autopost/tests/postAll.spec.ts');
  assert.match(post, /pageIdForRun && personalLeft <= 0 && !actingPage/);
  assert.match(post, /actingPage = await switchToPage\(activePage, pageIdForRun, userLabel\)/);
  assert.match(post, /กลุ่มที่ไม่ได้ลง`;[\s\S]{0,250}break;/, 'สลับไม่ติด = หยุดส่วนที่เหลือ');
  assert.match(post, /if \(posted && !actingPage\) personalLeft -= 1;/);
  assert.match(post, /posterName: actingPage\?\.name \|\|/, 'หาลิงก์โพสต์ของเพจด้วยชื่อเพจ');
  assert.match(post, /postAsPageId: actingPage\?\.id/);
  // งานอื่นทำในนามตัวเอง: ล็อกอินทุกครั้งเริ่มในนามตัวเอง
  assert.match(read('../autopost/src/helpers/facebookLogin.ts'), /await actAsPersonal\(workingPage/);
  assert.doesNotMatch(read('../autopost/tests/facebookGroupCheck.spec.ts'), /switchToPage/);
  assert.doesNotMatch(read('../autopost/tests/collectComments.spec.ts'), /switchToPage/);
});

test('โพสต์ในนามเพจจดเลขเพจลง post_logs ทั้งทางฐานตรงและทาง API', () => {
  assert.match(read('../autopost/server/db.js'), /UPDATE post_logs SET as_page_id = \$2 WHERE id = \$1/);
  assert.match(read('../autopost/server/index.js'), /as_page_id: body\.as_page_id/);
  assert.equal((read('../autopost/src/helpers/saveToSheet.ts').match(/as_page_id: postLogOpts\.asPageId/g) || []).length, 2);
});

test('หน้าสร้างโพสต์ไม่ขึ้นชื่อเพจ = ไม่กดโพสต์', () => {
  const src = read('../autopost/src/helpers/postToGroup.ts');
  assert.match(src, /options\.postAsPageName && !\(await composerPostsAs\(composerDialog, options\.postAsPageName\)\)/);
  const id = read('../autopost/src/helpers/pageIdentity.ts');
  assert.match(id, /c\.name === 'i_user'/, 'ยืนยันด้วยคุกกี้ที่ Facebook ใช้บอกว่าใช้งานในนามใคร');
  // รอบจริงแรก (15 ธ.ค. 2569): อ่านคุกกี้แค่ www ทั้งที่ Facebook ไทยพาไป web.facebook.com · กดปุ่ม "สลับ" แถบซ้ายแทน "สลับเลย"
  assert.match(id, /page\.context\(\)\.cookies\(\)\.catch/, 'อ่านคุกกี้ทุกโดเมน');
  assert.match(id, /สลับเลย\|Switch now/);
  assert.match(id, /จัดการเพจ\|จัดการ\|Manage Page/, 'ชื่อเพจไม่ใช่หัวข้อแถบซ้าย');
});

test('บันทึกเลขเพจไม่ทับค่าอื่นใน post_settings', () => {
  const repo = read('../web/lib/repo.ts');
  assert.match(repo, /COALESCE\(post_settings, '\{\}'::jsonb\) \|\| jsonb_build_object\('as_page_id', \$2::text\)/);
  assert.match(repo, /COALESCE\(post_settings, '\{\}'::jsonb\) - 'as_page_id'/);
});

test('เพดานรวมของบัญชีที่มีเพจ = เพดานบัญชี × 2 · ไม่มีเพจเท่าเดิม', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { effectiveDailyCapFor, personalDailyCapFor, asPageIdOf } = require('../autopost/server/post-pacing.js');
  const env = { POST_SAFETY_RAMP: '0' };
  const base = { id: 'fb_0000000000000000aaaaaaaa', daily_cap: 4, skip_warmup: true, paused_until: null, pause_reason: null };
  assert.equal(effectiveDailyCapFor({ ...base, post_settings: {} }, 30, { env }), 4);
  assert.equal(effectiveDailyCapFor({ ...base, post_settings: { as_page_id: '61500000000001' } }, 30, { env }), 8);
  assert.equal(personalDailyCapFor({ ...base, post_settings: { as_page_id: '61500000000001' } }, 30, { env }), 4);
  assert.equal(asPageIdOf({ post_settings: '{"as_page_id":"61500000000001"}' }), '61500000000001');
  assert.equal(asPageIdOf({ post_settings: { as_page_id: 'abc' } }), null);
});
