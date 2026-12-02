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

async function tableExists(): Promise<boolean> {
  const rows = await q<{ t: string | null }>(`SELECT to_regclass('applicant_applications')::text AS t`);
  return Boolean(rows[0]?.t);
}

/** ใบสมัครของแต่ละคน ล่าสุดก่อน */
export async function applicationsByCandidate(candidateIds: string[]): Promise<Map<string, ApplicantApplication[]>> {
  const ids = candidateIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const out = new Map<string, ApplicantApplication[]>();
  if (!ids.length || !(await tableExists())) return out;
  const rows = await q<ApplicantApplication>(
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

export type InboxRun = { platform: string; department: string | null; finished_at: string | null; status: string; new_count: number; saved: number };

/** รอบดึงล่าสุดของแต่ละบัญชี — ให้เห็นว่าดึงอยู่จริง */
export async function latestInboxRuns(): Promise<InboxRun[]> {
  return q<InboxRun>(
    `SELECT DISTINCT ON (r.connector_id) r.platform, c.department, r.finished_at, r.status,
            COALESCE(r.new_count, 0)::int AS new_count,
            COALESCE((r.reason_counts->>'applicant_inbox_saved')::int, 0) AS saved
       FROM scrape_runs r
       LEFT JOIN connectors c ON c.id = r.connector_id
      WHERE r.criteria->>'mode' = 'applicant_inbox' AND r.status <> 'running'
      ORDER BY r.connector_id, r.started_at DESC`,
  );
}
