import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { anchorPlanToTitle, qualifyingPositions, titleUsableAsRole, titleUsableAsSearchTerm } from '../src/core/job-family.js';

// 15 ธ.ค. 2569 เจ้าของถามว่าใช้ DeepSeek แปลงคำค้นดีขึ้นไหม — ระบบใช้ DeepSeek อยู่แล้ว
// ที่พลาดมาจากชื่อใบที่ระบบเอาไปค้นเป็นคำแรกเสมอ
const reception = {
  family: 'A', familyLabel: '🎭 Presentation-Forward', level: 'staff',
  positions: ['พนักงานต้อนรับ', 'พนักงานประชาสัมพันธ์', 'เจ้าหน้าที่ต้อนรับ'], hardFilters: [],
};

test('ใบชื่อ "ทั่วไป" → ไม่ค้นคำนี้ และไม่นับคนที่เคยเป็นพนักงานทั่วไปว่าตรงสาย', () => {
  const plan = anchorPlanToTitle(reception, 'ทั่วไป');
  assert.equal(plan.positions[0], 'พนักงานต้อนรับ');
  assert.ok(!plan.positions.includes('ทั่วไป'));
  assert.equal(plan.titleTerm, undefined);
  assert.ok(!qualifyingPositions(plan.positions, plan.titleTerm).includes('ทั่วไป'));
  assert.equal(titleUsableAsRole('ทั่วไป'), false);
  assert.equal(titleUsableAsRole('พนักงานทั่วไป'), true, 'ชื่อตำแหน่งจริงที่มีคำว่าทั่วไปยังใช้ได้');
});

test('ใบชื่ออังกฤษ "A/Reception" → ไม่เอาไปค้น แต่ยังนับว่าตรงสายได้', () => {
  const plan = anchorPlanToTitle(reception, 'A/Reception');
  assert.equal(plan.positions[0], 'พนักงานต้อนรับ');
  assert.ok(!plan.positions.includes('A/Reception'));
  assert.equal(plan.titleTerm, 'A/Reception');
  assert.equal(titleUsableAsSearchTerm('A/Reception'), false);
  assert.equal(titleUsableAsSearchTerm('ช่างไฟฟ้า'), true);
});

test('งานหัวหน้าที่เหลือคำค้นไม่ถึง 3 คำ → เติมคำหัวหน้าในสายเดียวกัน', () => {
  const thin = { family: 'B', familyLabel: '🔧 Technical-Skilled', level: 'supervisor', positions: ['ช่างควบคุมงาน'], hardFilters: [] };
  const plan = anchorPlanToTitle(thin, 'ช่างเทคนิค');
  assert.ok(plan.positions.length >= 3, plan.positions.join(', '));
  assert.equal(plan.positions[0], 'ช่างควบคุมงาน');
  assert.ok(plan.positions.every((p) => /หัวหน้า|ควบคุม/.test(p)), plan.positions.join(', '));
});

test('งานหัวหน้าสายบริการ → ไม่เติม "หัวหน้าช่าง"', () => {
  const thin = { family: 'A', familyLabel: '🎭 Presentation-Forward', level: 'supervisor', positions: ['หัวหน้าพนักงานต้อนรับ'], hardFilters: [] };
  const plan = anchorPlanToTitle(thin, 'พนักงานต้อนรับ');
  assert.ok(!plan.positions.includes('หัวหน้าช่าง'), plan.positions.join(', '));
  assert.ok(plan.positions.length >= 3);
});

test('AI ล้มแล้วใบชื่อ "ทั่วไป" → ไม่ค้นด้วยคำนี้', async () => {
  const worker = await readFile(new URL('../src/tasks-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /const fallbackTitle = titleUsableAsRole\(searchIdentity\.searchTitle\) \? searchIdentity\.searchTitle : ''/);
});
