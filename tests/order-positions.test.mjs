import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NO_POSITION, countPositions, positionLabel } from '../src/core/order-positions.js';

// 15 ธ.ค. 2569 เจ้าของ: ตาราง "ใครสั่งเท่าไหร่" มีแต่จำนวน ไม่รู้ว่าสั่งให้ทำอะไร
test('นับใบต่อตำแหน่ง เรียงจากมากสุด · ช่องว่างซ้ำนับเป็นตำแหน่งเดียว · ไม่มีตำแหน่งนับแยก', () => {
  const rows = [
    { position: 'ช่างไฟฟ้า' }, { position: 'ประชาสัมพันธ์' }, { position: 'ช่างไฟฟ้า' },
    { position: 'เจ้าหน้าที่  ช่างอาคาร' }, { position: 'เจ้าหน้าที่ ช่างอาคาร' }, { position: 'ช่างไฟฟ้า' }, { position: null }, { position: '  ' },
  ];
  assert.deepEqual(countPositions(rows), [
    { position: 'ช่างไฟฟ้า', n: 3 },
    { position: 'เจ้าหน้าที่ ช่างอาคาร', n: 2 },
    { position: NO_POSITION, n: 2 },
    { position: 'ประชาสัมพันธ์', n: 1 },
  ]);
  assert.equal(countPositions(rows).reduce((a, x) => a + x.n, 0), rows.length, 'ผลรวมเท่าจำนวนใบ');
  assert.equal(positionLabel(' A/Reception '), 'A/Reception');
});

test('กดตำแหน่งในตารางสรุปแล้วรายการกรองด้วยชื่อเดียวกับที่นับ', () => {
  const page = fs.readFileSync(new URL('../web/app/(app)/orders/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /positionLabel\(r\.position\) === pos/);
  assert.match(page, /href\(\{ by: p\.who, pos: x\.position \}\)/);
  const log = fs.readFileSync(new URL('../web/lib/order-log.ts', import.meta.url), 'utf8');
  assert.match(log, /p\.positions = countPositions\(rowsByWho\.get\(p\.who\) \?\? \[\]\)/);
});
