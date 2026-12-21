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

/**
 * ค่าจากฟอร์มเพิ่มเพจ (ตั้งค่า → เพจ Facebook · เจ้าของสั่งผ่านห้อง Jarvis 21 ธ.ค. 2569)
 * units = รหัสธุรกิจที่รับ · ธุรกิจต้องให้คนเลือกเอง ไม่ใส่ค่าตั้งต้นให้
 * คืน { pageId, name, department } หรือ { error } เป็นข้อความบอกคน
 */
export function fbPageInput({ page, name, department }, units) {
  const pageId = pageIdFromInput(page);
  if (!pageId) {
    return {
      error: pageId === ''
        ? 'ใส่ลิงก์เพจหรือเลขเพจก่อน'
        : 'อ่านเลขเพจไม่ได้ ลิงก์เพจที่เป็นชื่อตัวอักษรใช้ไม่ได้ ให้ใส่เลขเพจ (ดูที่หน้าเพจ → เกี่ยวกับ → ความโปร่งใสของเพจ)',
    };
  }
  const cleanName = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!cleanName) return { error: 'ใส่ชื่อเพจก่อน' };
  if (cleanName.length > 200) return { error: 'ชื่อเพจยาวเกิน 200 ตัวอักษร' };
  const code = String(department ?? '').trim().toUpperCase();
  if (!code) return { error: 'เลือกธุรกิจของเพจก่อน' };
  if (!units.includes(code)) return { error: `ไม่รู้จักธุรกิจ ${code}` };
  return { pageId, name: cleanName, department: code };
}
