import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { anchorPlanToTitle, qualifyingPositions, acceptedPositionsForTitle } from '../src/core/job-family.js';

// 11 ธ.ค. 2569 เจ้าของแจ้ง "Scrap มาไม่ตรง": ใบขอ "ช่างไฟฟ้า" เนื้องานเขียนกว้าง ๆ AI จัดเป็นสายบริการ
// ค้นพนักงานฝ่ายผลิต/พนักงานทั่วไป แล้วนับคนสายนั้นว่าผ่าน · 16 จาก 215 ใบใน 30 วันเป็นแบบนี้
const offRole = {
  family: 'D', familyLabel: '📋 Service-Operational', level: 'staff',
  positions: ['พนักงานปฏิบัติการ', 'พนักงานโรงงาน', 'พนักงานผลิต'],
  jobDna: 'ทำงานตามแผน', hardFilters: [{ field: 'license', value: 'ใบอนุญาตช่างไฟฟ้า' }], reason: 'x', model: 'm',
};

test('แผนอยู่คนละสายกับชื่อตำแหน่งที่รู้จัก → ใช้สายของชื่อตำแหน่ง เก็บเงื่อนไขบังคับไว้', () => {
  const plan = anchorPlanToTitle(offRole, 'ช่างไฟฟ้า');
  assert.equal(plan.family, 'B');
  assert.equal(plan.positions[0], 'ช่างไฟฟ้า');
  assert.ok(!plan.positions.some((p) => /ผลิต|โรงงาน|ปฏิบัติการ/.test(p)));
  assert.deepEqual(plan.hardFilters, offRole.hardFilters);
  assert.equal(plan.titleTerm, 'ช่างไฟฟ้า');
});

test('คนขับรถที่ถูกพาไปธุรการ → กลับเป็นสายขับรถ · คำค้นแรกตัดคำต่อท้ายชื่อ', () => {
  const plan = anchorPlanToTitle({ ...offRole, positions: ['พนักงานธุรการ', 'เจ้าหน้าที่ธุรการ'] }, 'พนักงานขับรถ นายไทย');
  assert.equal(plan.family, 'C');
  assert.equal(plan.positions[0], 'พนักงานขับรถ');
  assert.ok(!plan.positions.some((p) => /ธุรการ/.test(p)));
  assert.equal(plan.titleTerm, 'พนักงานขับรถ นายไทย');
});

test('แผนสายเดียวกัน → เก็บคำใกล้เคียงจากเนื้องาน แต่ชื่อตำแหน่งขึ้นก่อน', () => {
  const plumbing = { family: 'B', familyLabel: '🔧 Technical-Skilled', positions: ['ช่างประปา', 'ช่างสุขาภิบาล'], hardFilters: [] };
  const plan = anchorPlanToTitle(plumbing, 'เจ้าหน้าที่ ช่างอาคาร');
  assert.deepEqual(plan.positions, ['ช่างอาคาร', 'ช่างประปา', 'ช่างสุขาภิบาล']);
});

test('ชื่อตำแหน่งที่พจนานุกรมไม่รู้จัก → ไม่เปลี่ยนสาย แค่ให้ชื่อขึ้นก่อน · ไม่มีชื่อ = แผนเดิม', () => {
  const garden = { family: 'F', familyLabel: 'สวน', positions: ['คนสวน', 'พนักงานดูแลสวน'], hardFilters: [] };
  assert.deepEqual(anchorPlanToTitle(garden, 'งานดูแลสวน').positions, ['งานดูแลสวน', 'คนสวน', 'พนักงานดูแลสวน']);
  assert.equal(anchorPlanToTitle(garden, ''), garden);
  assert.equal(anchorPlanToTitle(null, 'ช่างไฟฟ้า'), null);
});

test('ไม่เติมคำค้นจาก Google Trends แล้ว (ได้คำผิดสาย เช่น ช่างเทคนิคทันตกรรม ช่างไฟฟ้ารถยนต์)', async () => {
  const src = await readFile(new URL('../src/core/job-family.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /fetchGoogleTrendsSuggestions|addSafeTrendPositions|trendAnchors/);
  const worker = await readFile(new URL('../src/tasks-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /platform: connector\.platform, title: searchIdentity\.searchTitle \}\)/);
  assert.match(worker, /accepted_positions: qualifyingPositions\(dp\.positions, dp\.titleTerm\)/);
});

// เจ้าของ 11 ธ.ค. 2569: "ช่างอาคาร แต่เนื้องานบอก วางแผน จัดการ ก็คือหัวหน้า"
test('ชื่อระดับพนักงาน แต่เนื้องานเป็นงานหัวหน้า → ค้นและนับผ่านเฉพาะตำแหน่งหัวหน้า', () => {
  const sup = { family: 'B', familyLabel: '🔧 Technical-Skilled', level: 'supervisor', positions: ['หัวหน้าช่าง', 'โฟร์แมน', 'ผู้ควบคุมงาน'], hardFilters: [] };
  const plan = anchorPlanToTitle(sup, 'เจ้าหน้าที่ ช่างอาคาร');
  assert.deepEqual(plan.positions, ['หัวหน้าช่าง', 'โฟร์แมน', 'ผู้ควบคุมงาน']);
  assert.equal(plan.titleTerm, undefined, 'ชื่อระดับพนักงานไม่นับว่าผ่าน');
});

test('งานหัวหน้าที่ถูกย้ายสายตามชื่อตำแหน่ง → สร้างคำหัวหน้าในสายของชื่อ ไม่ตกไปคำระดับพนักงาน', () => {
  const supOff = { family: 'D', familyLabel: '📋 Service-Operational', level: 'supervisor', positions: ['หัวหน้างานผลิต', 'ผู้ควบคุมการผลิต'], hardFilters: [] };
  const plan = anchorPlanToTitle(supOff, 'ช่างไฟฟ้า');
  assert.equal(plan.family, 'B');
  assert.equal(plan.positions[0], 'หัวหน้าช่างไฟฟ้า');
  assert.ok(plan.positions.every((p) => /หัวหน้า|ผู้ควบคุม/.test(p)));
  assert.equal(plan.titleTerm, undefined);
});

test('ชื่อตำแหน่งเป็นหัวหน้าอยู่แล้ว → ขึ้นก่อนและนับผ่าน', () => {
  const sup = { family: 'B', familyLabel: '🔧 Technical-Skilled', level: 'supervisor', positions: ['หัวหน้าช่าง', 'โฟร์แมน'], hardFilters: [] };
  const plan = anchorPlanToTitle(sup, 'หัวหน้าช่างอาคาร');
  assert.equal(plan.positions[0], 'หัวหน้าช่างอาคาร');
  assert.equal(plan.titleTerm, 'หัวหน้าช่างอาคาร');
});

// 11 ธ.ค. 2569: ใบช่างอาคารได้ช่างโรงงาน/คนอยากทำฝ่ายผลิตเพราะ "ช่างเทคนิค" นับว่าผ่าน
test('คำกว้างใช้ค้นได้ แต่ไม่นับว่าตรงสาย ยกเว้นเป็นชื่อในใบขอเอง', () => {
  const terms = ['ช่างอาคาร', 'ช่างเทคนิค', 'ช่างซ่อมบำรุง', 'ช่างไฟฟ้า', 'พนักงานฝ่ายผลิต'];
  assert.deepEqual(qualifyingPositions(terms, 'เจ้าหน้าที่ ช่างอาคาร'), ['เจ้าหน้าที่ ช่างอาคาร', 'ช่างอาคาร', 'ช่างซ่อมบำรุง', 'ช่างไฟฟ้า']);
  assert.ok(qualifyingPositions(terms, 'ช่างเทคนิค').includes('ช่างเทคนิค'));
  assert.ok(!acceptedPositionsForTitle('ช่างไฟฟ้า').includes('ช่างเทคนิค'));
  assert.ok(acceptedPositionsForTitle('ช่างไฟฟ้า').includes('ช่างอาคาร'));
});
