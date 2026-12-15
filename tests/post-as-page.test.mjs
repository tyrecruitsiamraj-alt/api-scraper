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

test('บอทสลับเป็นเพจหลังล็อกอินทุกงานที่ทำในกลุ่ม · สลับไม่ติดไม่โพสต์ในนามตัวเอง', () => {
  const post = read('../autopost/tests/postAll.spec.ts');
  assert.match(post, /actingPage = await switchToPage\(activePage, asPageId, userLabel\)/);
  assert.match(post, /currentUserId = null;\n\s*continue;/, 'สลับไม่ติด = ข้ามบัญชีนี้');
  assert.match(post, /postAsPageName: actingPage\?\.name/);
  assert.match(read('../autopost/tests/facebookGroupCheck.spec.ts'), /switchToPage\(activePage, asPageId, label\)/);
  assert.equal((read('../autopost/tests/collectComments.spec.ts').match(/switchToPage\(/g) || []).length, 3, 'ทุกครั้งที่ล็อกอินใหม่');
});

test('หน้าสร้างโพสต์ไม่ขึ้นชื่อเพจ = ไม่กดโพสต์', () => {
  const src = read('../autopost/src/helpers/postToGroup.ts');
  assert.match(src, /options\.postAsPageName && !\(await composerPostsAs\(composerDialog, options\.postAsPageName\)\)/);
  const id = read('../autopost/src/helpers/pageIdentity.ts');
  assert.match(id, /c\.name === 'i_user'/, 'ยืนยันด้วยคุกกี้ที่ Facebook ใช้บอกว่าใช้งานในนามใคร');
});

test('บันทึกเลขเพจไม่ทับค่าอื่นใน post_settings', () => {
  const repo = read('../web/lib/repo.ts');
  assert.match(repo, /COALESCE\(post_settings, '\{\}'::jsonb\) \|\| jsonb_build_object\('as_page_id', \$2::text\)/);
  assert.match(repo, /COALESCE\(post_settings, '\{\}'::jsonb\) - 'as_page_id'/);
});
