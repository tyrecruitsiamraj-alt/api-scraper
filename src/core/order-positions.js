/**
 * ตำแหน่งที่แต่ละคนสั่ง (เจ้าของ 15 ธ.ค. 2569: ตาราง "ใครสั่งเท่าไหร่" บอกแต่จำนวน ไม่รู้ว่าสั่งให้ทำอะไร)
 * นิยามเดียว ใช้ทั้งตารางสรุป (นับ) และตัวกรองรายการ (กดตำแหน่งแล้วเห็นใบ) — ชื่อต้องตรงกันทั้งสองที่
 */
export const NO_POSITION = 'ไม่ระบุตำแหน่ง';

/** ชื่อตำแหน่งที่ใช้แสดง/กรอง: ตัดช่องว่างซ้ำ · ว่าง = ไม่ระบุตำแหน่ง */
export function positionLabel(position) {
  const s = String(position ?? '').replace(/\s+/g, ' ').trim();
  return s || NO_POSITION;
}

/** นับใบต่อตำแหน่ง เรียงจากสั่งมากสุด แล้วตามตัวอักษร */
export function countPositions(rows) {
  const m = new Map();
  for (const r of rows || []) {
    const key = positionLabel(r?.position);
    m.set(key, (m.get(key) || 0) + 1);
  }
  return [...m.entries()]
    .map(([position, n]) => ({ position, n }))
    .sort((a, b) => b.n - a.n || a.position.localeCompare(b.position, 'th'));
}
