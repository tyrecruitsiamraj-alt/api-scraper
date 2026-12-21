import test from 'node:test';
import assert from 'node:assert/strict';
import { fbPageDepartments, fbPageInput } from '../src/core/fb-page-id.js';

const UNITS = ['LBD', 'LBA', 'LM'];

test('รับเลขเพจหรือลิงก์ที่มี id= พร้อมชื่อและธุรกิจ (ข้อมูลสมมติ)', () => {
  assert.deepEqual(fbPageInput({ page: '100012345678901', name: '  เพจ  ทดสอบ ', departments: ['lbd'] }, UNITS),
    { pageId: '100012345678901', name: 'เพจ ทดสอบ', departments: ['LBD'] });
  assert.equal(fbPageInput({ page: 'https://www.facebook.com/profile.php?id=61550000000001', name: 'x', departments: 'LM' }, UNITS).pageId, '61550000000001');
});

test('เพจหนึ่งใช้ได้หลายธุรกิจ ไม่ซ้ำ เรียงตามลำดับ LBD LBA LM', () => {
  assert.deepEqual(fbPageDepartments(['LBA', 'LBD', 'LBA'], UNITS).departments, ['LBD', 'LBA']);
});

test('ลิงก์ชื่อตัวอักษรใช้ไม่ได้ ต้องเป็นเลขเพจ', () => {
  assert.match(fbPageInput({ page: 'https://www.facebook.com/ExamplePage', name: 'x', departments: ['LBD'] }, UNITS).error, /เลขเพจ/);
  assert.match(fbPageInput({ page: '', name: 'x', departments: ['LBD'] }, UNITS).error, /ใส่ลิงก์เพจ/);
});

test('ต้องมีชื่อ และต้องเลือกธุรกิจเอง ไม่มีค่าตั้งต้น', () => {
  assert.match(fbPageInput({ page: '123456789', name: '  ', departments: ['LBD'] }, UNITS).error, /ชื่อเพจ/);
  assert.match(fbPageInput({ page: '123456789', name: 'x', departments: [] }, UNITS).error, /เลือกธุรกิจ/);
  assert.match(fbPageInput({ page: '123456789', name: 'x', departments: ['HR'] }, UNITS).error, /ไม่รู้จักธุรกิจ HR/);
});
