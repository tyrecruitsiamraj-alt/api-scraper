import test from 'node:test';
import assert from 'node:assert/strict';
import { splitCriteria, siteFiltersGender } from '../src/core/candidate-match.js';
import { buildSearchUrl } from '../src/providers/jobthai/client.js';

test('JobBKK: ส่งเพศไปกรองที่เว็บด้วย และยังกรองซ้ำในระบบ', () => {
  const r = splitCriteria({ position: 'ผู้ประสานงาน', gender: 'ชาย', education: 'ปวช.' }, { siteGender: true });
  assert.equal(r.siteCriteria.gender, 'ชาย');
  assert.equal(r.localFilters.gender, 'ชาย');
  assert.equal(r.siteCriteria.education, undefined);
});

test('ไม่เปิด siteGender: เพศกรองในระบบอย่างเดียว', () => {
  const r = splitCriteria({ position: 'ผู้ประสานงาน', gender: 'ชาย' });
  assert.equal(r.siteCriteria.gender, undefined);
  assert.equal(r.localFilters.gender, 'ชาย');
});

test('JobThai กับ JobBKK ส่งเพศไปกรองตอนค้น · เว็บอื่นไม่ส่ง', () => {
  assert.equal(siteFiltersGender('jobthai'), true);
  assert.equal(siteFiltersGender('jobbkk'), true);
  assert.equal(siteFiltersGender('upload'), false);
});

test('JobThai: งานขอผู้ชาย ลิงก์ค้นมี gender=M (ใบ LAM6910005 วิศวกร อยุธยา)', () => {
  const { siteCriteria } = splitCriteria(
    { position: 'วิศวกร', gender: 'ชาย', province: 'พระนครศรีอยุธยา', ageMin: 25, ageMax: 45 },
    { siteGender: siteFiltersGender('jobthai') }
  );
  const url = new URL(buildSearchUrl(siteCriteria));
  assert.equal(url.searchParams.get('gender'), 'M');
  assert.equal(url.searchParams.get('position_field'), 'วิศวกร');
});

test('JobThai: ไม่ระบุเพศ = ไม่กรองเพศที่เว็บ', () => {
  const { siteCriteria } = splitCriteria({ position: 'Call Center', gender: '' }, { siteGender: siteFiltersGender('jobthai') });
  assert.equal(new URL(buildSearchUrl(siteCriteria)).searchParams.get('gender'), '');
});
