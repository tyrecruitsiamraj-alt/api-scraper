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
 * เพจหนึ่งใช้ได้หลายธุรกิจ (เจ้าของ 21 ธ.ค. 2569: เพจศูนย์รวมงานขับรถ ธุรการ ประชาสัมพันธ์ ใช้กับ LBD และ LBA)
 * units = รหัสธุรกิจที่รับ เรียงตามลำดับนี้ · ธุรกิจต้องให้คนเลือกเอง ไม่ใส่ค่าตั้งต้นให้
 * คืน { pageId, name, departments } หรือ { error } เป็นข้อความบอกคน
 */
export function fbPageInput({ page, name, departments }, units) {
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
  const picked = fbPageDepartments(departments, units);
  if (picked.error) return { error: picked.error };
  return { pageId, name: cleanName, departments: picked.departments };
}

/** ธุรกิจที่ติ๊ก → รายการไม่ซ้ำ เรียงตาม units · ว่าง = ให้เลือกก่อน */
export function fbPageDepartments(values, units) {
  const list = (Array.isArray(values) ? values : [values])
    .map((v) => String(v ?? '').trim().toUpperCase())
    .filter(Boolean);
  if (!list.length) return { error: 'เลือกธุรกิจของเพจก่อน อย่างน้อย 1 ธุรกิจ' };
  const unknown = list.find((c) => !units.includes(c));
  if (unknown) return { error: `ไม่รู้จักธุรกิจ ${unknown}` };
  return { departments: units.filter((u) => list.includes(u)) };
}
