import 'server-only';
import { q } from './db';

/**
 * ใบสมัครที่คนสมัครเข้ามาเองที่ประกาศของเรา (เครื่องค้นดึงจากกล่องใบสมัคร JobBKK/JobThai รอบ 08:00 และ 17:00)
 * ตาราง applicant_applications สร้างโดยงานดึงรอบแรก — ยังไม่มีตาราง = ยังไม่เคยดึง ไม่มีป้าย
 */
export type ApplicantApplication = {
  candidate_id: string;
  platform: string;
  department: string | null;
  position_title: string | null;
  applied_at: string | null;
  source_url: string | null;
};

/** 'none' = ยังไม่เคยดึง · 'basic' = มีตารางแต่ยังไม่มีคอลัมน์ไฟล์แนบ (เครื่องค้นยังไม่อัปเดต) · 'uploads' = ครบ */
async function tableState(): Promise<'none' | 'basic' | 'uploads'> {
  const rows = await q<{ t: string | null; up: boolean }>(
    `SELECT to_regclass('applicant_applications')::text AS t,
            EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = current_schema() AND table_name = 'applicant_applications' AND column_name = 'upload_id') AS up`,
  );
  if (!rows[0]?.t) return 'none';
  return rows[0].up ? 'uploads' : 'basic';
}

/**
 * ใบสมัครของแต่ละคน ล่าสุดก่อน
 * ใบที่มีเรซูเม่ในเว็บ = candidate_id ของใบ · ใบส่งไฟล์/อีเมล = ผู้สมัครจากไฟล์แนบที่เครื่องอ่านไฟล์บันทึกแล้ว (resume_uploads)
 */
export async function applicationsByCandidate(candidateIds: string[]): Promise<Map<string, ApplicantApplication[]>> {
  const ids = candidateIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const out = new Map<string, ApplicantApplication[]>();
  if (!ids.length) return out;
  const state = await tableState();
  if (state === 'none') return out;
  const rows = state === 'uploads'
    ? await q<ApplicantApplication>(
      `SELECT COALESCE(a.candidate_id, u.candidate_id)::text AS candidate_id, a.platform, c.department,
              a.position_title, a.applied_at, a.source_url
         FROM applicant_applications a
         LEFT JOIN connectors c ON c.id = a.connector_id
         LEFT JOIN resume_uploads u ON u.id = a.upload_id
        WHERE COALESCE(a.candidate_id, u.candidate_id) = ANY($1::uuid[])
          AND (a.status = 'saved' OR (a.status = 'uploaded' AND u.status IN ('saved', 'review', 'merged')))
        ORDER BY a.applied_at DESC NULLS LAST, a.fetched_at DESC`,
      [ids],
    )
    : await q<ApplicantApplication>(
      `SELECT a.candidate_id::text, a.platform, c.department, a.position_title, a.applied_at, a.source_url
         FROM applicant_applications a
         LEFT JOIN connectors c ON c.id = a.connector_id
        WHERE a.candidate_id = ANY($1::uuid[]) AND a.status = 'saved'
        ORDER BY a.applied_at DESC NULLS LAST, a.fetched_at DESC`,
      [ids],
    );
  for (const r of rows) {
    const list = out.get(r.candidate_id) ?? [];
    list.push(r);
    out.set(r.candidate_id, list);
  }
  return out;
}

export type InboxRun = { platform: string; department: string | null; finished_at: string | null; status: string; new_count: number; saved: number; uploaded: number };

/** รอบดึงล่าสุดของแต่ละบัญชี — ให้เห็นว่าดึงอยู่จริง */
export async function latestInboxRuns(): Promise<InboxRun[]> {
  return q<InboxRun>(
    `SELECT DISTINCT ON (r.connector_id) r.platform, c.department, r.finished_at, r.status,
            COALESCE(r.new_count, 0)::int AS new_count,
            COALESCE((r.reason_counts->>'applicant_inbox_saved')::int, 0) AS saved,
            COALESCE((r.reason_counts->>'applicant_inbox_uploaded')::int, 0) AS uploaded
       FROM scrape_runs r
       LEFT JOIN connectors c ON c.id = r.connector_id
      WHERE r.criteria->>'mode' = 'applicant_inbox' AND r.status <> 'running'
      ORDER BY r.connector_id, r.started_at DESC`,
  );
}
