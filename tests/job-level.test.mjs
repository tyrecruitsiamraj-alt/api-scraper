import test from 'node:test';
import assert from 'node:assert/strict';
import { keepLevelTerms, anchorPlanToTitle, isSearchableTerm, siteAcceptsEnglish } from '../src/core/job-family.js';

// 16 พ.ย. 2569 LMO6911012: หน้าที่คุมทีมพนักงานดูแลสวน — เจ้าของ "ค้นหาคนสวน ต่อให้เจอก็ไม่ตอบโจทย์"
test('งานระดับหัวหน้า: เก็บเฉพาะคำค้นตำแหน่งคุมคน', () => {
  const terms = ['หัวหน้าคนสวน', 'หัวหน้างานสวน', 'ผู้ควบคุมงานสวน', 'โฟร์แมน', 'ซุปเปอร์ไวเซอร์', 'พนักงานดูแลสวน', 'คนสวน', 'ช่างจัดสวน'];
  assert.deepEqual(keepLevelTerms(terms, 'supervisor'), ['หัวหน้าคนสวน', 'หัวหน้างานสวน', 'ผู้ควบคุมงานสวน', 'โฟร์แมน', 'ซุปเปอร์ไวเซอร์']);
  assert.deepEqual(keepLevelTerms(['คนสวน'], 'supervisor'), [], 'คำจาก Trends/คำที่เคยได้คนเยอะ ระดับพนักงาน ไม่ถูกเติม');
});

test('งานระดับพนักงาน หรือไม่รู้ระดับ: ไม่ตัดอะไร', () => {
  assert.deepEqual(keepLevelTerms(['คนสวน', 'หัวหน้าคนสวน'], 'staff'), ['คนสวน', 'หัวหน้าคนสวน']);
  assert.deepEqual(keepLevelTerms(['คนสวน'], undefined), ['คนสวน']);
});

// 16 ธ.ค. 2569: ใบ Operation Manager (คุมหลายไซต์ผ่านหัวหน้างาน รับผิดชอบ P&L) เคยได้ "หัวหน้างาน" "ซุปเปอร์ไวเซอร์" ปน
test('งานระดับผู้จัดการ เก็บแค่คำผู้จัดการ/หัวหน้าฝ่าย ไม่เอาคำระดับหัวหน้างาน', () => {
  const terms = ['ผู้จัดการฝ่ายปฏิบัติการ', 'Operation Manager', 'หัวหน้าฝ่ายปฏิบัติการ', 'หัวหน้างาน', 'ซุปเปอร์ไวเซอร์', 'ผู้ควบคุมงาน', 'Operations Supervisor', 'พนักงานธุรการ'];
  assert.deepEqual(keepLevelTerms(terms, 'manager'), ['ผู้จัดการฝ่ายปฏิบัติการ', 'Operation Manager', 'หัวหน้าฝ่ายปฏิบัติการ']);
});

test('ใบขอระดับผู้จัดการ ยึดชื่อตำแหน่งแล้วยังตัดคำระดับหัวหน้างานทิ้ง', () => {
  const plan = { family: 'D', familyLabel: 'D', level: 'manager', positions: ['ผู้จัดการโครงการ', 'หัวหน้างาน', 'ผู้จัดการไซต์'] };
  const out = anchorPlanToTitle(plan, 'ผู้จัดการฝ่ายปฏิบัติการ');
  assert.deepEqual(out.positions, ['ผู้จัดการฝ่ายปฏิบัติการ', 'ผู้จัดการโครงการ', 'ผู้จัดการไซต์']);
  assert.equal(out.titleTerm, 'ผู้จัดการฝ่ายปฏิบัติการ');
});

test('คำอังกฤษใช้ค้นได้เฉพาะเว็บที่รับ (JobThai) · JobBKK ยังไทยเท่านั้น', () => {
  assert.equal(siteAcceptsEnglish('jobthai'), true);
  assert.equal(siteAcceptsEnglish('jobbkk'), false);
  assert.equal(isSearchableTerm('Operation Manager'), false);
  assert.equal(isSearchableTerm('Operation Manager', { allowEnglish: true }), true);
  assert.equal(isSearchableTerm('ผู้จัดการ Operation', { allowEnglish: true }), false, 'ไทยปนอังกฤษไม่ใช่ชื่อตำแหน่งที่คนเขียน');
  assert.equal(isSearchableTerm('Manager responsible for multi-site BPO delivery', { allowEnglish: true }), false, 'วลีบรรยายยาว');
  assert.equal(isSearchableTerm('ผู้จัดการฝ่ายปฏิบัติการ', { allowEnglish: true }), true);
});
