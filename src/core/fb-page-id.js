/**
 * เลขเพจ Facebook จากที่คนวางในช่อง "โพสต์ในนามเพจ" (เจ้าของสั่ง 15 ธ.ค. 2569)
 * รับเลขล้วน หรือลิงก์ที่มี id=เลข (เพจแบบใหม่ profile.php?id=…) · ว่าง = เลิกโพสต์ในนามเพจ
 * คืน '' = ว่าง · null = อ่านไม่ออก (ลิงก์ชื่อเพจแบบตัวอักษรใช้ไม่ได้ บอทต้องใช้เลขเพจ)
 */
export function pageIdFromInput(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (/^\d{5,25}$/.test(s)) return s;
  const m = s.match(/[?&]id=(\d{5,25})(?:\D|$)/);
  return m ? m[1] : null;
}
