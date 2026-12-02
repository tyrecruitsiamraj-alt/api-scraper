/**
 * ป้าย "สมัครเอง" บนหน้าผู้สมัคร — คนที่สมัครเข้ามาที่ประกาศของเราเองบน JobBKK/JobThai (เจ้าของ 2 ธ.ค. 2569)
 * รูปแบบที่เจ้าของเคาะ: "สมัครเอง · JobThai LBA · ตำแหน่งที่สมัคร · 1 ธ.ค."
 */
const PLATFORM = { jobbkk: 'JobBKK', jobthai: 'JobThai' };

/** "1 ธ.ค." ตามเวลาไทย · ไม่มีวันที่ = '' */
export function shortThaiDate(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' });
}

/** บัญชีที่รับใบ: "JobThai LBA" (แผนกของบัญชี) — ไม่มีแผนกใช้ชื่อเว็บอย่างเดียว */
export function inboxAccountLabel({ platform, department } = {}) {
  return [PLATFORM[platform] ?? platform ?? '', String(department ?? '').trim().toUpperCase()].filter(Boolean).join(' ');
}

export function applicantApplicationLabel(app = {}) {
  return ['สมัครเอง', inboxAccountLabel(app), String(app.position_title ?? '').trim(), shortThaiDate(app.applied_at)]
    .filter(Boolean)
    .join(' · ');
}
