import test from 'node:test';
import assert from 'node:assert/strict';
import { rankProbedTerms, probeLabel } from '../src/core/term-probe.js';
import { isSearchableTerm, visibleLength, titleUsableAsSearchTerm } from '../src/core/job-family.js';

test('ความยาวคำไม่นับสระบน-ล่างและวรรณยุกต์ — ผู้จัดการฝ่ายปฏิบัติการไม่โดนตัดแล้ว', () => {
  assert.equal(visibleLength('ผู้จัดการฝ่ายปฏิบัติการ'), 16);
  assert.equal(isSearchableTerm('ผู้จัดการฝ่ายปฏิบัติการ'), true);
  assert.equal(titleUsableAsSearchTerm('ผู้จัดการฝ่ายปฏิบัติการ'), true);
  // วลีบรรยายยาวยังตัดเหมือนเดิม · อังกฤษยังตัด
  assert.equal(isSearchableTerm('ผู้เชี่ยวชาญด้านเทคโนโลยีการสื่อสารองค์กร'), false);
  assert.equal(isSearchableTerm('Operation Manager'), false);
  assert.equal(isSearchableTerm(''), false);
});

test('เรียงคำค้นตามจำนวนคนที่ลองค้นเจอ · 0 ตัดทิ้ง · ไม่รู้ผลไว้ท้าย', () => {
  const terms = ['ผู้จัดการฝ่ายปฏิบัติการ', 'ผู้จัดการฝ่ายงาน', 'ผู้จัดการโครงการ', 'หัวหน้าฝ่ายปฏิบัติการ', 'ผู้จัดการศูนย์'];
  const counts = new Map([
    ['ผู้จัดการฝ่ายปฏิบัติการ', { count: 12 }],
    ['ผู้จัดการฝ่ายงาน', { count: 0 }],
    ['ผู้จัดการโครงการ', { count: 30, capped: true }],
    ['หัวหน้าฝ่ายปฏิบัติการ', { count: 12 }],
    ['ผู้จัดการศูนย์', { count: null }],
  ]);
  const { ranked, dropped } = rankProbedTerms(terms, counts);
  assert.deepEqual(ranked, ['ผู้จัดการฝ่ายปฏิบัติการ', 'ผู้จัดการโครงการ', 'หัวหน้าฝ่ายปฏิบัติการ', 'ผู้จัดการศูนย์']);
  assert.deepEqual(dropped, ['ผู้จัดการฝ่ายงาน']);
});

test('คำที่ยังไม่ได้ลองค้นไม่ถือว่าไม่มีคน', () => {
  const { ranked, dropped } = rankProbedTerms(['ก', 'ข'], new Map());
  assert.deepEqual(ranked, ['ก', 'ข']);
  assert.deepEqual(dropped, []);
});

test('ป้ายจำนวนบนจอ', () => {
  assert.equal(probeLabel({ count: 30, capped: true }), '30+ คน');
  assert.equal(probeLabel({ count: 4 }), '4 คน');
  assert.equal(probeLabel(null), 'ยังไม่รู้');
});

test('คำกว้างคนเยอะไม่แซงคำที่ตรงงานที่สุด · แต่ถ้าคำแรกไม่เจอใครก็ตัดทิ้ง', () => {
  const terms = ['ผู้จัดการฝ่ายปฏิบัติการ', 'หัวหน้างาน', 'ผู้จัดการโครงการ'];
  const a = rankProbedTerms(terms, new Map([['ผู้จัดการฝ่ายปฏิบัติการ', { count: 3 }], ['หัวหน้างาน', { count: 30 }], ['ผู้จัดการโครงการ', { count: 9 }]]));
  assert.deepEqual(a.ranked, ['ผู้จัดการฝ่ายปฏิบัติการ', 'หัวหน้างาน', 'ผู้จัดการโครงการ']);
  const b = rankProbedTerms(terms, new Map([['ผู้จัดการฝ่ายปฏิบัติการ', { count: 0 }], ['หัวหน้างาน', { count: 30 }], ['ผู้จัดการโครงการ', { count: 9 }]]));
  assert.deepEqual(b.ranked, ['หัวหน้างาน', 'ผู้จัดการโครงการ']);
  assert.deepEqual(b.dropped, ['ผู้จัดการฝ่ายปฏิบัติการ']);
});
