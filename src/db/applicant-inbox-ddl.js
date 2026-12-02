/**
 * ใบสมัครที่คนสมัครเข้ามาเองที่ประกาศงานของเรา (กล่องใบสมัคร JobBKK ICMS / JobThai) — เพิ่มอย่างเดียว ตารางใหม่ ไม่แตะตารางเดิม
 * เจ้าของสั่ง 2 ธ.ค. 2569: ดึงวันละ 2 รอบ 08:00 และ 17:00 · เก็บเป็นคลังกลาง ไม่ผูกใบขอ · หน้าผู้สมัครติดป้าย "สมัครเอง"
 *
 * หนึ่งแถว = ใบสมัครหนึ่งใบบนเว็บ (คนเดียวสมัครหลายตำแหน่ง = หลายแถว ชี้ผู้สมัครคนเดียวกัน)
 * status: saved บันทึกผู้สมัครแล้ว · uploaded ไฟล์แนบเข้าคิวอ่านเรซูเม่แล้ว (upload_id) · skipped ไม่มีเรซูเม่/ไฟล์ หรือไม่มีชื่อ/ช่องทางติดต่อ
 *         failed เปิดใบไม่ได้ (ลองใหม่รอบหน้า)
 * งานดึงสร้างตารางเองตอนเริ่ม (lock_timeout สั้น — ฐานใช้ร่วมกับระบบอื่น)
 */
export const APPLICANT_INBOX_DDL = `
CREATE TABLE IF NOT EXISTS applicant_applications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform        text NOT NULL,
  connector_id    uuid NOT NULL,
  application_id  text NOT NULL,
  apply_type      text,
  external_id     text,
  position_title  text,
  applied_at      timestamptz,
  source_url      text,
  candidate_id    uuid REFERENCES candidates(id) ON DELETE SET NULL,
  status          text NOT NULL DEFAULT 'saved',
  note            text,
  run_id          uuid,
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  fetched_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, connector_id, application_id)
);
-- ใบส่งไฟล์/ส่งอีเมล (2 ธ.ค. 2569 รอบสอง): ไฟล์แนบเข้าคิวอ่านเรซูเม่ที่อัปโหลด (resume_uploads) · ผู้สมัครได้จากแถวนั้นเมื่ออ่านเสร็จ
ALTER TABLE applicant_applications ADD COLUMN IF NOT EXISTS upload_id uuid;
CREATE INDEX IF NOT EXISTS idx_applicant_applications_candidate ON applicant_applications (candidate_id, applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_applicant_applications_applied ON applicant_applications (applied_at DESC);
`;
