import 'server-only';
import { randomUUID } from 'node:crypto';
import type { GroupSector } from './group-sectors';
import { normalizeGroupJobTypes } from './group-job-types';
import type { GroupJobType } from './group-job-types';
import { pool, q } from './db';
import { getCandidateDuplicates } from './candidate-duplicates';
import { liveCounts, postedOutcome } from '../../src/core/post-task-state.js';
import { TEXT_FIELDS } from '../../src/core/resume-fields.js';
import { dailyRemaining } from '../../src/core/scrape-task-result.js';
import { syncJarvisPostOrders } from '../../src/core/jarvis-post-sync.js';
import { evaluateContentQuality, operatorFacingQuality, qualityFailureMessages } from '../../src/core/content-quality.js';
import type { ContentQualityResult } from '../../src/core/content-quality.js';
import { evaluateWorkflowReadiness } from '../../src/core/workflow-readiness.js';
import type { WorkflowReadiness } from '../../src/core/workflow-readiness.js';
import { CONTENT_DISABLED_OPERATOR_MESSAGE, isContentGenerationEnabled, PRODUCT_MODULES } from './product-scope';
import { renderPoster } from '../../src/core/poster.js';
import { applyTrustedPosterFacts } from '../../src/core/campaign-facts.js';
import { postCaptionIssues } from '../../src/core/post-caption-check.js';
import { groupLinkIssues, parseGroupLinks } from '../../autopost/server/group-apply-link.js';
import { captionToCommentFor, imageRefFor, isImageOnly, jarvisImageUrl, noApplyLink, postBgFor, postModeIssue, shortTextFor } from '../../autopost/server/jarvis-post-image.js';
import { normalizePosterLayout, normalizePosterStandard, posterFieldsForQuality, posterStandardFromFields, POSTER_TEMPLATE_ID, POSTER_TEMPLATE_VERSION, withPosterTemplate, buildPosterSvg } from '../../src/core/poster-template.js';
import type { PosterLayout, PosterStandard } from '../../src/core/poster-template.js';
import { evaluateResumeQualification } from '../../src/core/resume-qualification.js';
import { maskThaiIds } from '../../src/core/thai-id-mask.js';
import { scrapeQueuePin, selectPreferredScrapeWorker } from '../../src/core/worker-selection.js';
import { dailyCapCeiling, effectiveDailyCapFor, needsWarmup, nurtureDays, nurtureReason, isNurtureReason, NURTURE_REASON_PREFIX } from '../../autopost/server/post-pacing.js';
import { fbLimitCountSql, isRetiredReason, retireByPersonStatements, returnToPostingStatements } from '../../autopost/server/fb-limit-pause.js';
import { assertAgeRange, buildScrapeCriteria, hydrateJobSnapshot, jobDescriptionFromJarvis, scrapeRequestProblems } from './scrape-intake.js';

// schema ของ autopost — แยกต่อ project ได้ผ่าน env (ไม่ตั้ง = so_autopost_jobs เดิม)
// ใช้กับทุก query ข้าม schema ไปฝั่ง autopost. ค่าจาก env เราคุมเอง (ไม่ใช่ input ผู้ใช้)
const AP_SCHEMA = process.env.AUTOPOST_SCHEMA || 'so_autopost_apiscraper';
if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(AP_SCHEMA)) {
  throw new Error(`AUTOPOST_SCHEMA ไม่ถูกต้อง: ${AP_SCHEMA}`);
}
const AP = `"${AP_SCHEMA}"`;
/** ค่าสูงสุดของเพดานโพสต์ต่อบัญชีต่อวัน (50) — ค่าที่ตั้งรายบัญชีเกินนี้ แสดงและใช้เป็น 50 (autopost/server/post-pacing.js) */
const FB_CAP = dailyCapCeiling();
// Worker compatibility is a semantic contract, not a stale Git SHA baked into
// the Web bundle. A UI-only deploy must not turn an already compatible worker
// offline. content_pipeline + declared capabilities below are the enforceable
// contract; an environment can optionally pin a release SHA for a controlled
// deployment. source_sha remains visible in the heartbeat for diagnosis.
const REQUIRED_WORKER_BUILD_SHA = String(
  process.env.REQUIRED_WORKER_BUILD_SHA || '',
).trim();
const REQUIRED_CONTENT_PIPELINE = 'evidence-v1';

function workerBuildMatches(meta: Record<string, unknown> | null | undefined): boolean {
  return (!REQUIRED_WORKER_BUILD_SHA || String(meta?.build_sha || '') === REQUIRED_WORKER_BUILD_SHA)
    && String(meta?.content_pipeline || '') === REQUIRED_CONTENT_PIPELINE;
}

export type CandidateRow = {
  id: string;
  full_name: string | null;
  prefix: string | null;
  phone: string | null;
  email: string | null;
  province: string | null;
  age: string | null;
  expected_salary: string | null;
  desired_positions: string | null;
  last_updated_at: string;
  latest_source_seen_at: string | null;
  latest_search_rank: number | null;
  platforms: string[];
  asset_count: number;
  profile_asset_id: string | null;
  viewed_at: string | null;
  viewed_by: string | null;
  called_at: string | null;
  called_by: string | null;
  /** แถวอื่นที่เป็นคนเดียวกัน (เบอร์/อีเมลตรงกัน) ซ่อนไว้ใต้แถวนี้ */
  duplicate_ids: string[];
};

export type CandidateFilter = {
  search?: string;
  platform?: string;
  position?: string;
  province?: string;
  updatedDays?: number; // อัปเดตภายใน N วันล่าสุด
  activity?: 'viewed' | 'unviewed' | 'called' | 'uncalled';
  /** คนสั่ง Scrap (อีเมลใน Jarvis หรือคนสร้างงานบนเว็บ) — ผู้สมัครที่มาจากงานของคนนี้ */
  requestedBy?: string;
  limit?: number;
  offset?: number;
  /** ภายใน: ซ่อนแถวที่ซ้ำ (ไม่ใช่แถวหลักของกลุ่ม) */
  excludeIds?: string[];
};

/** สร้าง WHERE ร่วมกันระหว่าง list กับ count (params ต่อเนื่องกัน) */
function buildCandidateWhere(opts: CandidateFilter, params: unknown[]): string {
  const where: string[] = [];
  if (opts.search) {
    params.push(`%${opts.search}%`);
    where.push(`(c.full_name ILIKE $${params.length} OR c.phone ILIKE $${params.length} OR c.desired_positions ILIKE $${params.length})`);
  }
  if (opts.platform) {
    params.push(opts.platform);
    where.push(`EXISTS (SELECT 1 FROM candidate_sources s WHERE s.candidate_id = c.id AND s.platform = $${params.length})`);
  }
  if (opts.position) {
    params.push(`%${opts.position}%`);
    where.push(`c.desired_positions ILIKE $${params.length}`);
  }
  if (opts.province) {
    params.push(opts.province);
    where.push(`c.province = $${params.length}`);
  }
  if (opts.updatedDays && opts.updatedDays > 0) {
    params.push(opts.updatedDays);
    where.push(`EXISTS (SELECT 1 FROM candidate_sources su WHERE su.candidate_id=c.id AND su.last_seen_at >= now() - ($${params.length} || ' days')::interval)`);
  }
  if (opts.requestedBy) {
    params.push(opts.requestedBy.trim().toLowerCase());
    where.push(`EXISTS (
      SELECT 1 FROM scrape_task_candidates tc
        JOIN scrape_tasks t ON t.id = tc.task_id
        LEFT JOIN LATERAL (
          SELECT r.requested_by_name FROM "jarvis_rm".job_posting_requests r
           WHERE t.source_request_no IS NOT NULL AND r.request_no = t.source_request_no
           ORDER BY r.created_at DESC LIMIT 1
        ) jr ON true
       WHERE tc.candidate_id = c.id
         AND lower(COALESCE(NULLIF(TRIM(jr.requested_by_name), ''), NULLIF(TRIM(t.criteria->>'created_by'), ''))) = $${params.length})`);
  }
  // คนเดียวกันที่ซ้ำ: แสดงเฉพาะแถวหลัก (ตอนค้นหา/กรองคนสั่ง แสดงทุกแถว จะได้ไม่หายไปเพราะแถวหลักมาจากงานอื่น)
  if (opts.excludeIds?.length && !opts.search && !opts.requestedBy) {
    params.push(opts.excludeIds);
    where.push(`c.id <> ALL($${params.length}::uuid[])`);
  }
  if (opts.activity === 'viewed') {
    where.push(`EXISTS (SELECT 1 FROM candidate_activity av WHERE av.candidate_id = c.id AND av.activity_type = 'viewed')`);
  } else if (opts.activity === 'unviewed') {
    where.push(`NOT EXISTS (SELECT 1 FROM candidate_activity av WHERE av.candidate_id = c.id AND av.activity_type = 'viewed')`);
  } else if (opts.activity === 'called') {
    where.push(`EXISTS (SELECT 1 FROM candidate_activity ac WHERE ac.candidate_id = c.id AND ac.activity_type = 'called')`);
  } else if (opts.activity === 'uncalled') {
    where.push(`NOT EXISTS (SELECT 1 FROM candidate_activity ac WHERE ac.candidate_id = c.id AND ac.activity_type = 'called')`);
  }
  return where.length ? 'WHERE ' + where.join(' AND ') : '';
}

export async function listCandidates(opts: CandidateFilter = {}) {
  const { limit = 40, offset = 0 } = opts;
  const params: unknown[] = [];
  const dups = await getCandidateDuplicates();
  const whereSql = buildCandidateWhere({ ...opts, excludeIds: dups.hiddenIds }, params);
  params.push(limit);
  params.push(offset);
  const rows = await q<CandidateRow>(
    `SELECT c.id, c.full_name, c.prefix, c.phone, c.email, c.province, c.age, c.expected_salary,
            c.desired_positions, c.last_updated_at,
            (SELECT COALESCE(r.started_at, s.last_seen_at)
               FROM candidate_sources s LEFT JOIN scrape_runs r ON r.id=s.run_id
              WHERE s.candidate_id=c.id
              ORDER BY COALESCE(r.started_at, s.last_seen_at) DESC, s.search_rank ASC NULLS LAST
              LIMIT 1) AS latest_source_seen_at,
            (SELECT s.search_rank
               FROM candidate_sources s LEFT JOIN scrape_runs r ON r.id=s.run_id
              WHERE s.candidate_id=c.id
              ORDER BY COALESCE(r.started_at, s.last_seen_at) DESC, s.search_rank ASC NULLS LAST
              LIMIT 1) AS latest_search_rank,
            ARRAY(SELECT DISTINCT s.platform FROM candidate_sources s WHERE s.candidate_id = c.id) AS platforms,
            (SELECT count(*)::int FROM candidate_assets a WHERE a.candidate_id = c.id) AS asset_count,
            (SELECT a.id FROM candidate_assets a
              WHERE a.candidate_id = c.id AND a.kind = 'profile'
                AND a.download_status = 'success' AND a.content IS NOT NULL
              ORDER BY a.created_at DESC NULLS LAST, a.id DESC LIMIT 1) AS profile_asset_id,
            (SELECT av.occurred_at FROM candidate_activity av
              WHERE av.candidate_id = c.id AND av.activity_type = 'viewed'
              ORDER BY av.occurred_at DESC LIMIT 1) AS viewed_at,
            (SELECT av.actor FROM candidate_activity av
              WHERE av.candidate_id = c.id AND av.activity_type = 'viewed'
              ORDER BY av.occurred_at DESC LIMIT 1) AS viewed_by,
            (SELECT ac.occurred_at FROM candidate_activity ac
              WHERE ac.candidate_id = c.id AND ac.activity_type = 'called'
              ORDER BY ac.occurred_at DESC LIMIT 1) AS called_at,
            (SELECT ac.actor FROM candidate_activity ac
              WHERE ac.candidate_id = c.id AND ac.activity_type = 'called'
              ORDER BY ac.occurred_at DESC LIMIT 1) AS called_by
       FROM candidates c
      ${whereSql}
      ORDER BY latest_source_seen_at DESC NULLS LAST, latest_search_rank ASC NULLS LAST, c.last_updated_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  // รวมเว็บที่เจอของทุกแถวในกลุ่มเดียวกัน
  const otherIds = rows.flatMap((r) => (dups.membersOf.get(r.id) ?? []).filter((id) => id !== r.id));
  const otherPlatforms = otherIds.length
    ? await q<{ candidate_id: string; platform: string }>(
      `SELECT DISTINCT candidate_id, platform FROM candidate_sources WHERE candidate_id = ANY($1::uuid[])`,
      [otherIds],
    )
    : [];
  return rows.map((r) => {
    const duplicate_ids = (dups.membersOf.get(r.id) ?? []).filter((id) => id !== r.id);
    const platforms = [...new Set([
      ...(r.platforms ?? []),
      ...otherPlatforms.filter((p) => duplicate_ids.includes(p.candidate_id)).map((p) => p.platform),
    ])];
    return { ...r, platforms, duplicate_ids };
  });
}

export async function countCandidates(opts: CandidateFilter = {}) {
  const params: unknown[] = [];
  const dups = await getCandidateDuplicates();
  const whereSql = buildCandidateWhere({ ...opts, excludeIds: dups.hiddenIds }, params);
  const rows = await q<{ n: number }>(
    `SELECT count(*)::int n FROM candidates c ${whereSql}`,
    params,
  );
  return rows[0]?.n ?? 0;
}

/** ประวัติอื่นที่เป็นคนเดียวกับผู้สมัครนี้ (กติกาใน src/core/candidate-duplicates.js) */
export async function listSamePersonCandidates(candidateId: string) {
  const dups = await getCandidateDuplicates();
  const leader = dups.leaderOf.get(candidateId);
  const ids = leader ? (dups.membersOf.get(leader) ?? []).filter((id) => id !== candidateId) : [];
  if (!ids.length) return [];
  return q<{ id: string; full_name: string | null; desired_positions: string | null; last_updated_at: string; platforms: string[] }>(
    `SELECT c.id, c.full_name, c.desired_positions, c.last_updated_at,
            ARRAY(SELECT DISTINCT s.platform FROM candidate_sources s WHERE s.candidate_id = c.id) AS platforms
       FROM candidates c WHERE c.id = ANY($1::uuid[])
      ORDER BY c.last_updated_at DESC`,
    [ids],
  );
}

/** คนสั่ง Scrap ทั้งหมด พร้อมจำนวนผู้สมัครที่ได้ (สำหรับตัวกรอง "ใครสั่ง") */
export async function listCandidateRequesters(): Promise<{ requester: string; candidates: number }[]> {
  return q<{ requester: string; candidates: number }>(
    `SELECT lower(COALESCE(NULLIF(TRIM(jr.requested_by_name), ''), NULLIF(TRIM(t.criteria->>'created_by'), ''))) AS requester, count(DISTINCT tc.candidate_id)::int AS candidates
       FROM scrape_task_candidates tc
       JOIN scrape_tasks t ON t.id = tc.task_id
       LEFT JOIN LATERAL (
         SELECT r.requested_by_name FROM "jarvis_rm".job_posting_requests r
          WHERE t.source_request_no IS NOT NULL AND r.request_no = t.source_request_no
          ORDER BY r.created_at DESC LIMIT 1
       ) jr ON true
      WHERE lower(COALESCE(NULLIF(TRIM(jr.requested_by_name), ''), NULLIF(TRIM(t.criteria->>'created_by'), ''))) IS NOT NULL
      GROUP BY 1 ORDER BY 1`,
  ).catch(() => []);
}

/** รายชื่อจังหวัดที่มีในฐานผู้สมัคร (สำหรับ dropdown ฟิลเตอร์) */
export async function listCandidateProvinces(): Promise<string[]> {
  const rows = await q<{ province: string }>(
    `SELECT DISTINCT province FROM candidates
      WHERE province IS NOT NULL AND TRIM(province) <> ''
      ORDER BY province`,
  );
  return rows.map((r) => r.province);
}

export type CandidateJobGroupRow = {
  id: string;
  name: string;
  position: string;
  source_request_no: string | null;
  platform: string;
  connector_label: string;
  job_family: string | null;
  status: string;
  phase: string;
  target_count: number | null;
  total_count: number;
  qualified_count: number;
  needs_review_count: number;
  rejected_count: number;
  scored_count: number;
  latest_matched_at: string | null;
  created_at: string;
};

export type CandidateJobMatchRow = CandidateRow & {
  task_id: string;
  matched_position: string | null;
  qualification_status: 'qualified' | 'needs_review' | 'rejected';
  qualification_score: number | null;
  qualification_reasons: string[];
  qualification_evidence: Record<string, unknown>;
  assessment_ready: boolean;
  evaluated_at: string | null;
  first_matched_at: string;
  last_matched_at: string;
};

/** กล่องใบงานที่มีผู้สมัครจริง แยกจากคลังรวมเพื่อให้ Recruiter ไม่ต้องเดาว่าคนมาจากงานใด */
export async function listCandidateJobGroups(): Promise<CandidateJobGroupRow[]> {
  return q<CandidateJobGroupRow>(
    `SELECT t.id, t.name,
            COALESCE(NULLIF(t.criteria->>'position',''), NULLIF(t.criteria->>'keyword',''),
                     NULLIF(t.criteria->>'job_description',''), t.name) AS position,
            t.source_request_no, c.platform, c.label AS connector_label,
            NULLIF(t.adjacent_plan->>'family_label','') AS job_family,
            t.status, t.phase, t.target_count, t.created_at,
            count(tc.candidate_id)::int AS total_count,
            count(*) FILTER (WHERE tc.qualification_status='qualified')::int AS qualified_count,
            count(*) FILTER (WHERE tc.qualification_status='needs_review')::int AS needs_review_count,
            count(*) FILTER (WHERE tc.qualification_status='rejected')::int AS rejected_count,
            count(*) FILTER (WHERE tc.qualification_score IS NOT NULL
              AND (COALESCE(jsonb_array_length(tc.qualification_evidence->'passed'),0)
                 + COALESCE(jsonb_array_length(tc.qualification_evidence->'missing'),0)
                 + COALESCE(jsonb_array_length(tc.qualification_reasons),0)) > 0)::int AS scored_count,
            max(tc.last_matched_at) AS latest_matched_at
       FROM scrape_tasks t
       JOIN connectors c ON c.id=t.connector_id
       JOIN scrape_task_candidates tc ON tc.task_id=t.id
      GROUP BY t.id, c.platform, c.label
      ORDER BY max(tc.last_matched_at) DESC NULLS LAST, t.created_at DESC`,
  );
}

export async function getCandidateJobGroup(taskId: string): Promise<CandidateJobGroupRow | null> {
  const rows = await q<CandidateJobGroupRow>(
    `SELECT t.id, t.name,
            COALESCE(NULLIF(t.criteria->>'position',''), NULLIF(t.criteria->>'keyword',''),
                     NULLIF(t.criteria->>'job_description',''), t.name) AS position,
            t.source_request_no, c.platform, c.label AS connector_label,
            NULLIF(t.adjacent_plan->>'family_label','') AS job_family,
            t.status, t.phase, t.target_count, t.created_at,
            count(tc.candidate_id)::int AS total_count,
            count(*) FILTER (WHERE tc.qualification_status='qualified')::int AS qualified_count,
            count(*) FILTER (WHERE tc.qualification_status='needs_review')::int AS needs_review_count,
            count(*) FILTER (WHERE tc.qualification_status='rejected')::int AS rejected_count,
            count(*) FILTER (WHERE tc.qualification_score IS NOT NULL
              AND (COALESCE(jsonb_array_length(tc.qualification_evidence->'passed'),0)
                 + COALESCE(jsonb_array_length(tc.qualification_evidence->'missing'),0)
                 + COALESCE(jsonb_array_length(tc.qualification_reasons),0)) > 0)::int AS scored_count,
            max(tc.last_matched_at) AS latest_matched_at
       FROM scrape_tasks t
       JOIN connectors c ON c.id=t.connector_id
       LEFT JOIN scrape_task_candidates tc ON tc.task_id=t.id
      WHERE t.id=$1
      GROUP BY t.id, c.platform, c.label`,
    [taskId],
  );
  return rows[0] ?? null;
}

/** ผลต่อใบงาน: สถานะ Hard Gate มาก่อน แล้วจึงเรียงคะแนนที่มีหลักฐานจากมากไปน้อย */
export async function listCandidateJobMatches(taskId: string): Promise<CandidateJobMatchRow[]> {
  return q<CandidateJobMatchRow>(
    `SELECT c.id, c.full_name, c.prefix, c.phone, c.email, c.province, c.age, c.expected_salary,
            c.desired_positions, c.last_updated_at,
            tc.task_id, tc.matched_position, tc.qualification_status, tc.qualification_score,
            tc.qualification_reasons, tc.qualification_evidence, tc.evaluated_at,
            tc.first_matched_at, tc.last_matched_at,
            ((COALESCE(jsonb_array_length(tc.qualification_evidence->'passed'),0)
             + COALESCE(jsonb_array_length(tc.qualification_evidence->'missing'),0)
             + COALESCE(jsonb_array_length(tc.qualification_reasons),0)) > 0) AS assessment_ready,
            tc.last_matched_at AS latest_source_seen_at,
            s.search_rank AS latest_search_rank,
            ARRAY(SELECT DISTINCT sx.platform FROM candidate_sources sx WHERE sx.candidate_id=c.id) AS platforms,
            (SELECT count(*)::int FROM candidate_assets a WHERE a.candidate_id=c.id) AS asset_count,
            (SELECT a.id FROM candidate_assets a
              WHERE a.candidate_id=c.id AND a.kind='profile'
                AND a.download_status='success' AND a.content IS NOT NULL
              ORDER BY a.created_at DESC NULLS LAST, a.id DESC LIMIT 1) AS profile_asset_id,
            (SELECT av.occurred_at FROM candidate_activity av
              WHERE av.candidate_id=c.id AND av.activity_type='viewed'
              ORDER BY av.occurred_at DESC LIMIT 1) AS viewed_at,
            (SELECT av.actor FROM candidate_activity av
              WHERE av.candidate_id=c.id AND av.activity_type='viewed'
              ORDER BY av.occurred_at DESC LIMIT 1) AS viewed_by,
            (SELECT ac.occurred_at FROM candidate_activity ac
              WHERE ac.candidate_id=c.id AND ac.activity_type='called'
              ORDER BY ac.occurred_at DESC LIMIT 1) AS called_at,
            (SELECT ac.actor FROM candidate_activity ac
              WHERE ac.candidate_id=c.id AND ac.activity_type='called'
              ORDER BY ac.occurred_at DESC LIMIT 1) AS called_by
       FROM scrape_task_candidates tc
       JOIN candidates c ON c.id=tc.candidate_id
       LEFT JOIN candidate_sources s ON s.id=tc.candidate_source_id
      WHERE tc.task_id=$1
        -- เดิมซ่อนคนที่เรซูเม่ไม่ครบ (ชื่อ/เพศ/อายุ/ที่อยู่/การศึกษา/ประวัติงาน/ไฟล์แนบ) ตัวเลขหัวหน้ากับรายชื่อจึงไม่ตรงกัน
        -- ตั้งแต่ 4 พ.ย. 2569 คนพวกนี้เก็บเป็น "ต้องตรวจเพิ่ม" พร้อมบอกว่าขาดอะไร ต้องเห็นบนจอ
      ORDER BY CASE tc.qualification_status WHEN 'qualified' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END,
               CASE WHEN (COALESCE(jsonb_array_length(tc.qualification_evidence->'passed'),0)
                            + COALESCE(jsonb_array_length(tc.qualification_evidence->'missing'),0)
                            + COALESCE(jsonb_array_length(tc.qualification_reasons),0)) > 0
                    THEN tc.qualification_score END DESC NULLS LAST,
               CASE WHEN (tc.qualification_evidence->>'confidence_score') ~ '^\d+$'
                    THEN (tc.qualification_evidence->>'confidence_score')::int END DESC NULLS LAST,
               tc.last_matched_at DESC, c.full_name ASC`,
    [taskId],
  );
}

/**
 * ประเมินผลเก่าซ้ำจาก Candidate Spec ของงานและข้อมูล Resume ที่เก็บไว้แล้ว
 * ไม่เปิด Resume/ไม่เสียโควตา/ไม่แก้ข้อมูลผู้สมัครกลาง เปลี่ยนเฉพาะ Assessment ต่อ task.
 */
export async function reassessCandidateJob(taskId: string): Promise<number> {
  const taskRows = await q<{ criteria: Record<string, any>; adjacent_plan: Record<string, any> | null }>(
    `SELECT criteria, adjacent_plan FROM scrape_tasks WHERE id=$1`,
    [taskId],
  );
  const task = taskRows[0];
  if (!task) throw new Error('ไม่พบงานค้นหาผู้สมัคร');
  const criteria = task.criteria ?? {};
  const plan = task.adjacent_plan ?? {};
  const sourcingSpec: Record<string, any> = { ...(plan.sourcing_spec ?? {}) };
  const directPosition = String(criteria.position || criteria.keyword || '').trim();
  const plannedPositions = Array.isArray(plan.positions) ? plan.positions.map(String).filter(Boolean) : [];
  if (!Array.isArray(sourcingSpec.accepted_positions) || sourcingSpec.accepted_positions.length === 0) {
    sourcingSpec.accepted_positions = directPosition ? [directPosition] : plannedPositions;
  }
  sourcingSpec.scorecard_version = 'candidate-fit-v1';

  const candidates = await q<any>(
    `SELECT c.*, tc.candidate_id,
            COALESCE((SELECT s.raw_text FROM candidate_sources s
                       WHERE s.id=tc.candidate_source_id
                       LIMIT 1), '') AS source_raw_text,
            COALESCE((SELECT string_agg(a.extracted_text, ' ')
                       FROM candidate_assets a
                      WHERE a.candidate_id=c.id AND a.extracted_text IS NOT NULL), '') AS attachment_text
       FROM scrape_task_candidates tc
       JOIN candidates c ON c.id=tc.candidate_id
      WHERE tc.task_id=$1`,
    [taskId],
  );

  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    for (const candidate of candidates) {
      const assessment = evaluateResumeQualification({
        ...candidate,
        raw_text: [candidate.source_raw_text, candidate.attachment_text].filter(Boolean).join(' '),
      }, { criteria, sourcingSpec });
      await client.query(
        `UPDATE scrape_task_candidates
            SET qualification_status=$3, qualification_reasons=$4::jsonb,
                qualification_score=$5, qualification_evidence=$6::jsonb,
                evaluated_at=now()
          WHERE task_id=$1 AND candidate_id=$2`,
        [taskId, candidate.candidate_id, assessment.status, JSON.stringify(assessment.reasons),
         assessment.score, JSON.stringify(assessment.evidence)],
      );
    }
    await client.query(
      `WITH result AS (
         SELECT count(*) FILTER (WHERE qualification_status='qualified')::int AS qualified
           FROM scrape_task_candidates WHERE task_id=$1
       )
       UPDATE scrape_tasks t SET
         progress_got=result.qualified,
         status=CASE WHEN t.status IN ('done','partial')
                     THEN CASE WHEN result.qualified >= COALESCE(t.target_count,0) THEN 'done' ELSE 'partial' END
                     ELSE t.status END,
         phase=CASE WHEN t.phase IN ('done','partial')
                    THEN CASE WHEN result.qualified >= COALESCE(t.target_count,0) THEN 'done' ELSE 'partial' END
                    ELSE t.phase END,
         updated_at=now()
       FROM result WHERE t.id=$1`,
      [taskId],
    );
    await client.query('COMMIT');
    return candidates.length;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getCandidate(id: string) {
  const rows = await q<any>('SELECT * FROM candidates WHERE id = $1', [id]);
  if (!rows[0]) return null;
  const sources = await q<any>(
    `SELECT platform, external_id, source_url, connector_id, parse_status, first_seen_at, last_seen_at
       FROM candidate_sources WHERE candidate_id = $1 ORDER BY last_seen_at DESC`,
    [id],
  );
  const assets = await q<any>(
    `SELECT id, kind, title, file_type, mime, byte_size, download_status,
            extract_status, extracted_text, created_at
       FROM candidate_assets
      WHERE candidate_id = $1
      ORDER BY
        CASE WHEN kind = 'profile' THEN 0 ELSE 1 END,
        CASE WHEN download_status = 'success' THEN 0 ELSE 1 END,
        created_at DESC NULLS LAST,
        id DESC`,
    [id],
  );
  const activity = await q<any>(
    `SELECT id, activity_type, actor, note, occurred_at
       FROM candidate_activity WHERE candidate_id = $1 ORDER BY occurred_at DESC`,
    [id],
  );
  const viewed = activity.find((a) => a.activity_type === 'viewed');
  const called = activity.find((a) => a.activity_type === 'called');
  return {
    ...rows[0],
    sources,
    // ข้อความ OCR ส่งไปหน้าเว็บทั้งก้อน (เปิด Console เห็น) — ปิดเลขบัตรประชาชน ในฐานยังเก็บครบ
    assets: assets.map((a) => ({ ...a, extracted_text: maskThaiIds(a.extracted_text) })),
    activity,
    viewed_at: viewed?.occurred_at ?? null,
    viewed_by: viewed?.actor ?? null,
    called_at: called?.occurred_at ?? null,
    called_by: called?.actor ?? null,
    latest_call_note: called?.note ?? null,
  };
}

export async function recordCandidateActivity(input: {
  candidateId: string;
  activityType: 'viewed' | 'called';
  actor: string | null;
  note?: string | null;
}) {
  const rows = await q<{ id: string }>(
    `INSERT INTO candidate_activity (candidate_id, activity_type, actor, note)
     SELECT $1, $2, $3, $4
      WHERE EXISTS (SELECT 1 FROM candidates WHERE id = $1)
     RETURNING id`,
    [input.candidateId, input.activityType, input.actor, input.note ?? null],
  );
  if (!rows[0]) throw new Error('ไม่พบผู้สมัครที่ต้องการบันทึกกิจกรรม');
  return rows[0].id;
}

export async function getAssetBytes(id: string) {
  const rows = await q<{ title: string; file_type: string; mime: string; content: Buffer }>(
    'SELECT title, file_type, mime, content FROM candidate_assets WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------
export type ConnectorRow = {
  id: string;
  platform: string;
  label: string;
  username: string;
  scrape_limit: number;
  daily_cap: number;
  enabled: boolean;
  last_login_at: string | null;
  cooldown_until: string | null;
  created_at: string;
};

/** บัญชีค้นหาผู้สมัครที่ยังไม่ถูกลบ (deleted_at ว่าง) · ใช้ to_jsonb กันฐานที่ยังไม่มีคอลัมน์ */
const NOT_DELETED = `to_jsonb(connectors)->>'deleted_at' IS NULL`;

export async function listConnectors() {
  return q<ConnectorRow>(
    `SELECT id, platform, label, username, scrape_limit, daily_cap, enabled,
            last_login_at, cooldown_until, created_at
       FROM connectors WHERE ${NOT_DELETED} ORDER BY platform, label`,
  );
}

// Unified account row across ALL modules (scraper connectors + Facebook accounts).
// `key` is '<platform>:<id>'; strip the prefix to get the raw scraper connector id.
export type UnifiedConnectorRow = {
  key: string;
  platform: string;
  label: string;
  username: string | null;
  scrape_limit: number | null;
  daily_cap: number | null;
  enabled: boolean;
  cooldown_until: string | null;
  last_login_at: string | null;
  created_at: string;
  paused_until: string | null;
  pause_reason: string | null;
  used_today: number | null;
  preferred_worker: string | null;
  /** บัญชี Facebook ที่ใช้งานมานานแล้ว — ไม่ต้องจำกัดโพสต์ช่วงวอร์มบัญชีใหม่ */
  skip_warmup: boolean | null;
  /** มีรหัสผ่านบันทึกไว้แล้ว (ไม่ส่งตัวรหัสออกไป) */
  has_password: boolean;
  /** Facebook: โพสต์สูงสุดต่อวันที่ตั้งไว้ (daily_cap คือค่าที่โพสต์ได้จริงวันนี้) */
  daily_cap_setting?: number | null;
  /** Facebook: โพสต์ในนามเพจเลขนี้ (null = ในนามบัญชีตัวเอง) */
  as_page_id?: string | null;
  /** Facebook: id กลุ่มในคลังที่บัญชีนี้โพสต์ — scraper เป็น [] */
  group_ids: string[];
  /** รหัสธุรกิจ LBD/LBA/LM — null = ไม่ระบุ */
  department: string | null;
  /** จังหวัดที่บัญชีนี้ดูแล (คั่นจุลภาคได้) — null = ไม่ระบุ · ใช้กรองหน้าบัญชี */
  province: string | null;
  /** Facebook: ขอยืนยันตัวตนอยู่ (มีงานต้องทำที่เครื่อง) */
  needs_verification: boolean | null;
  /** Facebook: เครื่องที่ผูกไว้ยังส่งสัญญาณอยู่ — null = ไม่เกี่ยว (บัญชีค้นหา) */
  worker_online: boolean | null;
  /** Facebook: ทดลองโพสต์รูปอย่างเดียว แล้วคอมเมนต์แคปชันใต้โพสต์ (29 พ.ย. 2569) */
  caption_in_comment: boolean | null;
  /** JobThai: เครดิตดูเบอร์ + วันหมดสมาชิก ที่เครื่องค้นอ่านจากเว็บตอนเริ่มงานล่าสุด (null = ยังไม่เคยอ่าน) */
  account_status?: AccountStatus | null;
};

export type AccountStatus = {
  unlimited?: boolean;
  remaining?: number | null;
  max?: number | null;
  expires_at?: string | null;
  checked_at?: string | null;
};

/** คอลัมน์จังหวัดของบัญชี (runtime ALTER เหมือน department) */
async function ensureAccountProvinceColumns(): Promise<void> {
  await q('ALTER TABLE connectors ADD COLUMN IF NOT EXISTS province text');
  await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS province VARCHAR(255)`);
}

/** ตั้งจังหวัดของบัญชี — key '<platform>:<id>' */
export async function setAccountProvince(key: string, province: string | null): Promise<void> {
  await ensureAccountProvinceColumns();
  const platform = key.slice(0, key.indexOf(':'));
  const id = key.slice(key.indexOf(':') + 1);
  if (platform === 'facebook') await q(`UPDATE ${AP}.users SET province = $2 WHERE id = $1`, [id, province]);
  else await q('UPDATE connectors SET province = $2 WHERE id::text = $1', [id, province]);
}

export async function listAllConnectors() {
  await ensureAccountProvinceColumns().catch(() => {});
  // Query both schemas directly instead of v_connectors: the view belongs to an
  // older fixed autopost schema, while AUTOPOST_SCHEMA is now configurable.
  const scraper = await q<UnifiedConnectorRow>(
    `SELECT platform || ':' || id::text AS key, platform, label, username,
            scrape_limit, daily_cap, enabled, cooldown_until, last_login_at, created_at,
            NULL::timestamptz AS paused_until, NULL::text AS pause_reason,
            COALESCE((SELECT SUM(r.opened_count)::int FROM scrape_runs r
                       WHERE r.connector_id = connectors.id
                         AND r.started_at >= ((now() AT TIME ZONE 'Asia/Bangkok')::date::timestamp AT TIME ZONE 'Asia/Bangkok')), 0) AS used_today,
            NULL::text AS preferred_worker, NULL::boolean AS skip_warmup,
            (NULLIF(password_enc, '') IS NOT NULL) AS has_password,
            '[]'::jsonb AS group_ids,
            NULLIF(to_jsonb(connectors)->>'department', '') AS department,
            NULLIF(to_jsonb(connectors)->>'province', '') AS province,
            NULL::boolean AS needs_verification,
            NULL::boolean AS caption_in_comment,
            settings->'account_status' AS account_status,
            NULL::boolean AS worker_online
       FROM connectors WHERE ${NOT_DELETED}`,
  );

  let facebook: UnifiedConnectorRow[] = [];
  try {
    facebook = await q<UnifiedConnectorRow>(
      `SELECT 'facebook:' || u.id::text AS key, 'facebook'::text AS platform,
              COALESCE(NULLIF(TRIM(u.name), ''), u.email, u.env_key, u.id) AS label,
              COALESCE(u.email, u.env_key) AS username,
              NULL::integer AS scrape_limit, LEAST(COALESCE(u.daily_cap, ${FB_CAP}), ${FB_CAP})::integer AS daily_cap,
              true AS enabled, NULL::timestamptz AS cooldown_until,
              NULL::timestamptz AS last_login_at, u.created_at,
              u.paused_until, u.pause_reason,
              COALESCE((
                SELECT count(*)::int FROM ${AP}.post_logs pl
                 WHERE pl.user_id = u.id
                   AND (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date
                       = (now() AT TIME ZONE 'Asia/Bangkok')::date
              ), 0) AS used_today,
              (SELECT EXTRACT(EPOCH FROM (now() - MIN(first_at))) / 86400.0 FROM (
                 SELECT MIN(created_at) AS first_at FROM ${AP}.post_logs WHERE user_id = u.id
                 UNION ALL
                 SELECT MIN(created_at) FROM ${AP}.run_logs WHERE user_id = u.id AND level = 'success'
               ) t) AS age_days,
              u.id AS user_id, u.daily_cap AS daily_cap_setting,
              NULLIF(u.post_settings->>'as_page_id', '') AS as_page_id,
              NULLIF(to_jsonb(u)->>'preferred_worker', '') AS preferred_worker,
              COALESCE((to_jsonb(u)->>'skip_warmup')::boolean, false) AS skip_warmup,
              (NULLIF(u.password, '') IS NOT NULL) AS has_password,
              CASE WHEN jsonb_typeof(u.group_ids::jsonb) = 'array' THEN u.group_ids::jsonb ELSE '[]'::jsonb END AS group_ids,
              NULLIF(to_jsonb(u)->>'department', '') AS department,
              NULLIF(to_jsonb(u)->>'province', '') AS province,
              (NULLIF(to_jsonb(u)->>'needs_verification_since', '') IS NOT NULL) AS needs_verification,
              EXISTS (
                SELECT 1 FROM ${AP}.workers w
                 WHERE w.name = u.preferred_worker AND w.last_seen > now() - interval '2 minutes'
              ) AS worker_online,
              COALESCE((to_jsonb(u)->>'caption_in_comment')::boolean, false) AS caption_in_comment
         FROM ${AP}.users u`,
    );
    // เพดานที่โพสต์ได้จริงวันนี้ — นิยามเดียวกับ worker/หน้าโควต้า (ค่าตั้งดิบ 4 แต่บัญชีใหม่ได้จริง 2)
    facebook = facebook.map((row) => {
      const r = row as UnifiedConnectorRow & { user_id?: string; daily_cap_setting?: number | null; age_days?: number | null };
      const cap = effectiveDailyCapFor(
        { id: String(r.user_id), daily_cap: r.daily_cap_setting ?? null, skip_warmup: r.skip_warmup, paused_until: r.paused_until, pause_reason: r.pause_reason, post_settings: { as_page_id: r.as_page_id ?? null } },
        r.age_days == null ? null : Number(r.age_days),
      );
      return { ...row, daily_cap: cap };
    });
  } catch {
    // Schema รุ่นแรกอาจยังไม่มี daily_cap/paused columns หรือ post_logs.
    // ยังแสดงบัญชีพื้นฐานได้ เพื่อให้ Settings ไม่ล่มทั้งหน้า.
    try {
      facebook = await q<UnifiedConnectorRow>(
        `SELECT 'facebook:' || u.id::text AS key, 'facebook'::text AS platform,
                COALESCE(NULLIF(TRIM(u.name), ''), u.email, u.env_key, u.id) AS label,
                COALESCE(u.email, u.env_key) AS username,
                NULL::integer AS scrape_limit, ${FB_CAP}::integer AS daily_cap,
                true AS enabled, NULL::timestamptz AS cooldown_until,
                NULL::timestamptz AS last_login_at, u.created_at,
                NULL::timestamptz AS paused_until, NULL::text AS pause_reason,
                0::integer AS used_today,
                NULLIF(to_jsonb(u)->>'preferred_worker', '') AS preferred_worker,
                false AS skip_warmup,
                (NULLIF(u.password, '') IS NOT NULL) AS has_password,
                '[]'::jsonb AS group_ids,
                NULLIF(to_jsonb(u)->>'department', '') AS department,
                NULLIF(to_jsonb(u)->>'province', '') AS province,
                NULL::boolean AS needs_verification,
                NULL::boolean AS worker_online,
                false AS caption_in_comment
           FROM ${AP}.users u`,
      );
    } catch {
      facebook = [];
    }
  }

  return [...scraper, ...facebook].sort((a, b) =>
    `${a.platform}:${a.label}`.localeCompare(`${b.platform}:${b.label}`, 'th'),
  );
}

/** Connector ที่เลือกได้บนหน้าเจ้าหน้าที่ พร้อมเหตุผลเมื่อยังสั่งงานไม่ได้จริง. */
export type ScrapeConnectorOption = {
  id: string;
  platform: string;
  label: string;
  scrape_limit: number;
  available: boolean;
  block_reason: string | null;
};

/**
 * ห้ามให้ UI ชวนสั่ง JobBKK ซ้ำเมื่อหลักฐานล่าสุดยืนยันว่า account ไม่มี
 * Resume Search Talent. ไม่ปิด connector ถาวร: เมื่อ error หมดอายุหรือแก้สิทธิ์
 * แล้ว connector จะกลับมา selectable เอง.
 */
export async function listConnectorOptions(): Promise<ScrapeConnectorOption[]> {
  return q<ScrapeConnectorOption>(
    `SELECT c.id, c.platform, c.label, c.scrape_limit,
            CASE
              WHEN c.cooldown_until > now() THEN false
              WHEN EXISTS (
                SELECT 1 FROM scrape_tasks t
                 WHERE t.connector_id=c.id
                   AND t.status='error'
                   AND t.updated_at > now() - interval '24 hours'
                   AND (COALESCE(t.last_error,'') ILIKE '%Resume Search Talent premium page not ready%'
                        OR COALESCE(t.last_error,'') ILIKE '%/resumes/premium%')
              ) THEN false
              ELSE true
            END AS available,
            CASE
              WHEN c.cooldown_until > now() THEN 'บัญชีนี้พักการใช้งานชั่วคราวตามข้อจำกัดของแพลตฟอร์ม'
              WHEN EXISTS (
                SELECT 1 FROM scrape_tasks t
                 WHERE t.connector_id=c.id
                   AND t.status='error'
                   AND t.updated_at > now() - interval '24 hours'
                   AND (COALESCE(t.last_error,'') ILIKE '%Resume Search Talent premium page not ready%'
                        OR COALESCE(t.last_error,'') ILIKE '%/resumes/premium%')
              ) THEN 'บัญชีนี้ยังไม่มีสิทธิ์ Resume Search Talent — ใช้ JobThai หรือให้ผู้ดูแลตรวจแพ็กเกจ JobBKK'
              ELSE NULL
            END AS block_reason
       FROM connectors c
      WHERE c.enabled = true
      ORDER BY CASE c.platform WHEN 'jobthai' THEN 0 WHEN 'jobbkk' THEN 1 ELSE 2 END, c.label`,
  );
}

/**
 * โควต้าเปิดโปรไฟล์ที่เหลือวันนี้ของบัญชี — นิยามเดียวกับตัวค้น (src/pipeline.js → dailyRemaining)
 * นับต่อบัญชี (แต่ละบัญชีมีแพ็กเกจของตัวเอง) · นับวันตามเวลาไทย
 */
export async function connectorQuotaToday(id: string) {
  const rows = await q<{ platform: string; connector_cap: number; connector_today: number }>(
    `SELECT c.platform, c.daily_cap AS connector_cap,
            COALESCE((SELECT SUM(r.opened_count) FROM scrape_runs r WHERE r.connector_id = c.id
                       AND r.started_at >= ((now() AT TIME ZONE 'Asia/Bangkok')::date::timestamp AT TIME ZONE 'Asia/Bangkok')), 0)::int AS connector_today
       FROM connectors c
      WHERE c.id = $1`,
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    platform: r.platform,
    ...dailyRemaining({ connectorCap: Number(r.connector_cap), connectorToday: Number(r.connector_today) }),
  };
}

export async function getConnectorOption(id: string): Promise<ScrapeConnectorOption | null> {
  const options = await listConnectorOptions();
  return options.find((option) => option.id === id) ?? null;
}

export async function insertConnector(c: {
  platform: string;
  label: string;
  username: string;
  passwordEnc: string;
  scrapeLimit: number;
  dailyCap: number;
  /** รหัสธุรกิจ LBD/LBA/LM… — null = ไม่ระบุ */
  department?: string | null;
}) {
  await q('ALTER TABLE connectors ADD COLUMN IF NOT EXISTS department text'); // schema-029 แบบ runtime เหมือนฝั่ง Facebook
  const rows = await q<{ id: string }>(
    `INSERT INTO connectors (platform, label, username, password_enc, scrape_limit, daily_cap, department)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [c.platform, c.label, c.username, c.passwordEnc, c.scrapeLimit, c.dailyCap, c.department ?? null],
  );
  return rows[0].id;
}

/** Add one Facebook posting account to the configured Auto-Post schema. */
export async function insertFacebookConnector(c: {
  label: string;
  username: string;
  password: string;
  posterName?: string;
  contactPhone?: string;
  dailyCap: number;
  preferredWorker?: string;
  skipWarmup?: boolean;
  /** กลุ่ม Facebook ที่บัญชีนี้โพสต์ (id ในคลังกลุ่ม) — เลือกตั้งแต่ตอนเพิ่มบัญชี */
  groupIds?: string[];
  /** รหัสธุรกิจ LBD/LBA/LM… — null = ไม่ระบุ */
  department?: string | null;
}) {
  // These control columns are runtime migrations in the legacy Auto-Post server.
  // Ensure the one needed by this native Settings form before inserting.
  await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS daily_cap INTEGER`);
  await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS preferred_worker VARCHAR(255)`);
  await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS skip_warmup BOOLEAN NOT NULL DEFAULT false`);
  await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS department VARCHAR(16)`);
  const id = `fb_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  // ไม่ติ๊ก "ใช้งานมานานแล้ว" = เลี้ยงบัญชีก่อน N วัน ยังไม่โพสต์ (autopost/server/post-pacing.js)
  const nurture = c.skipWarmup ? 0 : nurtureDays();
  await q(
    `INSERT INTO ${AP}.users
       (id, env_key, name, poster_name, email, password, group_ids, blacklist_groups,
        post_settings, contact_phone, daily_cap, preferred_worker, skip_warmup, department,
        paused_until, pause_reason)
     VALUES ($1,$1,$2,$3,$4,$5,$10::jsonb,'[]'::jsonb,'{}'::jsonb,$6,$7,$8,$9,$11,
             CASE WHEN $12::int > 0 THEN now() + $12::int * INTERVAL '1 day' END,
             CASE WHEN $12::int > 0 THEN $13::text END)`,
    [
      id,
      c.label,
      c.posterName || c.label,
      c.username,
      c.password,
      c.contactPhone || null,
      c.dailyCap,
      c.preferredWorker?.trim() || null,
      Boolean(c.skipWarmup),
      JSON.stringify((c.groupIds ?? []).map(String)),
      c.department ?? null,
      nurture,
      nurtureReason(nurture),
    ],
  );
  return id;
}

export async function setConnectorEnabled(id: string, enabled: boolean) {
  await q('UPDATE connectors SET enabled = $2, updated_at = now() WHERE id = $1', [id, enabled]);
}

/**
 * "ลบ" บัญชีค้นหาผู้สมัคร = ปิดและซ่อนจากทุกหน้า ข้อมูลที่ผูกอยู่ (งาน Scrap · รายชื่อที่ได้ · ประวัติการค้น) อยู่ครบ
 * 23 พ.ย. 2569: เดิมลบแถวจริง ฐานลบงานตาม (ON DELETE CASCADE) งาน 39 ใบกับประวัติการค้น JobBKK หายทั้งหมด
 */
export async function deleteConnector(id: string) {
  await q('ALTER TABLE connectors ADD COLUMN IF NOT EXISTS deleted_at timestamptz');
  await q('UPDATE connectors SET enabled = false, deleted_at = now(), session_state = NULL, updated_at = now() WHERE id = $1', [id]);
}

/** แก้ข้อมูล Scraper connector (jobbkk/jobthai). password ว่าง = ไม่เปลี่ยนรหัสเดิม. */
export async function updateScraperConnector(
  id: string,
  c: { label: string; username: string; passwordEnc: string | null; department?: string | null },
) {
  if (c.department !== undefined) {
    await q('ALTER TABLE connectors ADD COLUMN IF NOT EXISTS department text');
    await q('UPDATE connectors SET department=$2, updated_at=now() WHERE id=$1', [id, c.department]);
  }
  // เปลี่ยนชื่อผู้ใช้หรือรหัส = ล้างการล็อกอินที่จำไว้ ไม่งั้นรอบถัดไปยังใช้บัญชีเดิม
  // (23 พ.ย. 2569: บัญชี JobThai เดิมหมดอายุ เปลี่ยนเป็นบัญชีใหม่แล้วระบบยังล็อกอินค้างด้วยบัญชีเก่า)
  if (c.passwordEnc) {
    await q('UPDATE connectors SET label=$2, username=$3, password_enc=$4, session_state=NULL, updated_at=now() WHERE id=$1', [
      id, c.label, c.username, c.passwordEnc,
    ]);
  } else {
    await q(
      `UPDATE connectors SET label=$2, username=$3,
              session_state = CASE WHEN username IS DISTINCT FROM $3 THEN NULL ELSE session_state END,
              updated_at=now()
        WHERE id=$1`,
      [id, c.label, c.username],
    );
  }
}

/** แก้ข้อมูลบัญชี Facebook. password ว่าง = ไม่เปลี่ยนรหัสเดิม. */
export async function updateFacebookAccount(
  id: string,
  c: { label: string; username: string; password: string | null; skipWarmup?: boolean; department?: string | null; dailyCap?: number; asPageId?: string },
) {
  // โพสต์ในนามเพจ (เจ้าของสั่ง 15 ธ.ค. 2569) — เก็บใน post_settings ไม่แตะค่าอื่นในก้อนเดียวกัน · '' = เลิก
  if (c.asPageId !== undefined) {
    await q(
      `UPDATE ${AP}.users
          SET post_settings = CASE WHEN $2 = '' THEN COALESCE(post_settings, '{}'::jsonb) - 'as_page_id'
                                   ELSE COALESCE(post_settings, '{}'::jsonb) || jsonb_build_object('as_page_id', $2::text) END,
              updated_at = now()
        WHERE id = $1`,
      [id, c.asPageId],
    );
  }
  // โพสต์สูงสุดต่อวันรายบัญชี (เจ้าของสั่ง 15 ธ.ค. 2569) — ค่าที่เกินเพดานถูกตัดที่ตัวคำนวณอยู่แล้ว
  if (c.dailyCap !== undefined) {
    await q(`UPDATE ${AP}.users SET daily_cap=$2, updated_at=now() WHERE id=$1`, [id, c.dailyCap]);
  }
  if (c.department !== undefined) {
    await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS department VARCHAR(16)`);
    await q(`UPDATE ${AP}.users SET department=$2, updated_at=now() WHERE id=$1`, [id, c.department]);
  }
  if (c.skipWarmup !== undefined) {
    await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS skip_warmup BOOLEAN NOT NULL DEFAULT false`);
    await q(`UPDATE ${AP}.users SET skip_warmup=$2, updated_at=now() WHERE id=$1`, [id, c.skipWarmup]);
    // ติ๊ก "ใช้งานมานานแล้ว" = เลิกช่วงเลี้ยงก่อนโพสต์ โพสต์ได้ทันที (พักด้วยเหตุอื่นไม่แตะ)
    if (c.skipWarmup) {
      await q(
        `UPDATE ${AP}.users SET paused_until=NULL, pause_reason=NULL, updated_at=now()
          WHERE id=$1 AND pause_reason LIKE $2`,
        [id, `${NURTURE_REASON_PREFIX}%`],
      );
    }
  }
  if (c.password) {
    await q(
      `UPDATE ${AP}.users SET name=$2, poster_name=$2, email=$3, password=$4, updated_at=now() WHERE id=$1`,
      [id, c.label, c.username, c.password],
    );
  } else {
    await q(`UPDATE ${AP}.users SET name=$2, poster_name=$2, email=$3, updated_at=now() WHERE id=$1`, [
      id, c.label, c.username,
    ]);
  }
}

/**
 * เลิกใช้บัญชี Facebook (ปุ่มหน้าบัญชี) — ไม่ลบแถว (เจ้าของ 18 ธ.ค. 2569)
 * ลบแถวจริงแล้วงานโพสต์หายตาม CASCADE ใบ Jarvis จับคู่โพสต์ที่ลงไปแล้วไม่ได้ · คืนได้จากปุ่ม "กลับมาใช้โพสต์"
 */
export async function retireFacebookAccount(id: string, actor: string | null): Promise<boolean> {
  const [upd, log] = retireByPersonStatements(`${AP}.users`, `${AP}.run_logs`, id, actor);
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(upd.sql, upd.params);
    if (rowCount) await client.query(log.sql, log.params);
    await client.query('COMMIT');
    return Boolean(rowCount);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** บัญชีที่เลิกใช้โพสต์ (โดน Facebook จำกัดครบ 4 ครั้ง) กลับมาใช้โพสต์ — อุ่นเครื่อง 2 วันก่อน นับครั้งใหม่ (fb-limit-pause.js) */
export async function returnFacebookAccountToPosting(id: string, actor: string | null): Promise<boolean> {
  const [upd, log] = returnToPostingStatements(`${AP}.users`, `${AP}.run_logs`, id, actor);
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(upd.sql, upd.params);
    if (rowCount) await client.query(log.sql, log.params);
    await client.query('COMMIT');
    return Boolean(rowCount);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// เพดานเปิดโปรไฟล์ต่อวัน — ต่อบัญชีค้นหา (connectors.daily_cap) ค่าเดียวกับที่ตัวค้นใช้ตัดสิน
// 1 ธ.ค. 2569: เลิกใช้เพดานรวมทั้งเว็บ (provider_limits) เพราะ LBD ซื้อแพ็กเกจ JobBKK แยกจาก LBA
// ---------------------------------------------------------------------------
// Start of calendar day in Asia/Bangkok (for daily quota counters).
const BANGKOK_DAY_START = `((now() AT TIME ZONE 'Asia/Bangkok')::date::timestamp AT TIME ZONE 'Asia/Bangkok')`;

export type AccountLimitRow = {
  id: string;
  platform: string;
  label: string;
  /** รหัสธุรกิจ LBD/LBA/LM — null = ไม่ระบุ */
  department: string | null;
  enabled: boolean;
  daily_cap: number;
  used_today: number;
  updated_at: string;
};

/** บัญชีค้นหาที่ยังไม่ถูกลบ พร้อมยอดเปิดโปรไฟล์วันนี้ของบัญชีนั้น */
export async function listAccountLimits() {
  return q<AccountLimitRow>(
    `SELECT c.id::text AS id, c.platform, c.label,
            NULLIF(UPPER(TRIM(to_jsonb(c)->>'department')), '') AS department,
            c.enabled, c.daily_cap, c.updated_at,
            COALESCE((SELECT SUM(r.opened_count)::int FROM scrape_runs r
                       WHERE r.connector_id = c.id
                         AND r.started_at >= ${BANGKOK_DAY_START}), 0) AS used_today
       FROM connectors c
      WHERE to_jsonb(c)->>'deleted_at' IS NULL
      ORDER BY CASE c.platform WHEN 'jobthai' THEN 0 WHEN 'jobbkk' THEN 1 ELSE 2 END,
               NULLIF(UPPER(TRIM(to_jsonb(c)->>'department')), '') NULLS LAST, c.label`,
  );
}

export async function setConnectorDailyCap(id: string, dailyCap: number) {
  await q('UPDATE connectors SET daily_cap = $2, updated_at = now() WHERE id::text = $1', [id, dailyCap]);
}

// Facebook posting quota is PER ACCOUNT (15/account/day), unlike the scraper platforms
// which have one platform-wide cap. For the platform-quota panel we aggregate ALL FB
// accounts into one card: posts today (all accounts) vs total capacity (Σ per-account cap).
// Guarded — returns null if the autopost schema/columns aren't present yet.
export type FacebookAccountQuota = {
  id: string;
  label: string;
  used_today: number;
  cap: number;
  paused: boolean;
  /** พักถึงเมื่อไร (มีค่าเมื่อ paused) */
  paused_until: string | null;
  /** เลิกใช้โพสต์ (โดน Facebook จำกัดครบ 4 ครั้ง) — ไม่ใช่พักชั่วคราว */
  retired: boolean;
  /** ช่วงเลี้ยงบัญชีก่อนโพสต์ (บัญชีเพิ่มใหม่) — paused_until = วันเริ่มโพสต์ */
  nurturing: boolean;
  /** บัญชีใหม่ที่ระบบอุ่นเครื่องให้วันละรอบ (autopost/server/post-pacing.js: needsWarmup) */
  warming_up: boolean;
  /** อุ่นเครื่องสำเร็จมาแล้วกี่วัน */
  warmup_days: number;
};
export type FacebookQuotaSummary = {
  accounts: number;
  paused: number;
  posts_today: number;
  capacity: number;
  cap_default: number;
  /** เพดานสูงสุดของระบบ — ตั้งต่อบัญชีเกินนี้ไม่ได้ */
  cap_max: number;
  /** รายบัญชี: โพสต์ได้อยู่ (เหลือมากสุดก่อน) → เต็มแล้ว → พัก (กลับมาเร็วสุดก่อน) → เลิกใช้โพสต์ */
  list: FacebookAccountQuota[];
};

/** ลำดับกลุ่มในรายการโควต้า: 0 โพสต์ได้อยู่ · 1 เต็มแล้ว · 2 พัก · 3 เลิกใช้โพสต์ (เจ้าของ 16 พ.ย. 2569: บัญชีที่ใช้ได้อยู่บนสุด) */
function quotaRank(a: FacebookAccountQuota): number {
  if (a.retired) return 3;
  if (a.paused) return 2;
  return a.used_today >= a.cap ? 1 : 0;
}

export async function facebookQuotaSummary(): Promise<FacebookQuotaSummary | null> {
  try {
    // เพดานคิดด้วยนิยามเดียวกับ worker (วอร์ม · กลับมาทีละน้อยหลังโดนจำกัด · สุ่มรายวัน) ไม่ใช่ค่าตั้งดิบ
    const raw = await q<{
      id: string; label: string; daily_cap: number | null; skip_warmup: boolean; paused_until: string | null; pause_reason: string | null;
      age_days: number | null; paused: boolean; used_today: number; warmup_days: number; post_settings: unknown;
    }>(
      `SELECT
         u.id AS id,
         COALESCE(NULLIF(TRIM(u.name), ''), u.email, u.id) AS label,
         u.daily_cap, COALESCE((to_jsonb(u)->>'skip_warmup')::boolean, false) AS skip_warmup,
         u.paused_until, u.pause_reason, u.post_settings,
         (SELECT EXTRACT(EPOCH FROM (now() - MIN(first_at))) / 86400.0 FROM (
            SELECT MIN(created_at) AS first_at FROM ${AP}.post_logs WHERE user_id = u.id
            UNION ALL
            SELECT MIN(created_at) FROM ${AP}.run_logs WHERE user_id = u.id AND level = 'success'
          ) t) AS age_days,
         (u.paused_until IS NOT NULL AND u.paused_until > now()) AS paused,
         COALESCE((
           SELECT count(*)::int FROM ${AP}.post_logs pl
            WHERE pl.user_id = u.id
              AND (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date
                  = (now() AT TIME ZONE 'Asia/Bangkok')::date
         ), 0) AS used_today,
         (SELECT count(DISTINCT (w.finished_at AT TIME ZONE 'Asia/Bangkok')::date)::int FROM ${AP}.post_run_queue w
           WHERE w.user_id = u.id AND w.mode = 'warmup' AND w.status = 'completed') AS warmup_days
       FROM ${AP}.users u`,
    );
    const rows = raw
      .map((r) => {
        const age = r.age_days == null ? null : Number(r.age_days);
        return { ...r, cap: effectiveDailyCapFor(r, age), warming_up: needsWarmup(r, age) };
      });
    if (rows.length === 0) return null;
    const list: FacebookAccountQuota[] = rows.map((r) => ({
      id: r.id,
      label: r.label,
      used_today: Number(r.used_today),
      cap: Number(r.cap),
      paused: r.paused,
      paused_until: r.paused ? r.paused_until : null,
      retired: r.paused && isRetiredReason(r.pause_reason),
      nurturing: r.paused && isNurtureReason(r.pause_reason),
      warming_up: r.warming_up,
      warmup_days: Number(r.warmup_days) || 0,
    }));
    list.sort(
      (a, b) =>
        quotaRank(a) - quotaRank(b) ||
        (quotaRank(a) === 0 ? b.cap - b.used_today - (a.cap - a.used_today) : 0) ||
        (quotaRank(a) === 2 ? Date.parse(a.paused_until ?? '') - Date.parse(b.paused_until ?? '') : 0) ||
        b.used_today - a.used_today ||
        a.label.localeCompare(b.label, 'th'),
    );
    // ค่าที่ตั้งไว้ (daily_cap) ที่พบบ่อยสุด — เป็นค่า prefill ของช่องปรับ cap
    // ไม่ใช้เพดานวันนี้ (หลังวอร์ม/สุ่ม) ไม่งั้นช่องขึ้น 2 แล้วกด "ใช้กับทุกบัญชี" จะลดบัญชีเก่าเหลือ 2 ไปด้วย
    const capCounts = new Map<number, number>();
    for (const r of rows) {
      const set = Math.min(FB_CAP, Number(r.daily_cap) || FB_CAP);
      capCounts.set(set, (capCounts.get(set) ?? 0) + 1);
    }
    const cap_default = [...capCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? FB_CAP;
    return {
      accounts: list.length,
      paused: list.filter((a) => a.paused).length,
      posts_today: list.reduce((s, a) => s + a.used_today, 0),
      capacity: list.reduce((s, a) => s + a.cap, 0),
      cap_default,
      cap_max: FB_CAP,
      list,
    };
  } catch (e) {
    console.warn(`[quota] อ่านโควต้า Facebook ไม่ได้: ${(e as Error).message}`);
    return null;
  }
}

/** ตั้งเพดานโพสต์ต่อบัญชี/วัน ให้ทุกบัญชี Facebook (จาก panel โควต้า) */
export async function setFacebookDailyCapForAll(cap: number) {
  await q(`UPDATE ${AP}.users SET daily_cap = $1, updated_at = now()`, [cap]);
}

// สถานะการโพสต์ Auto-Post — ให้เห็นว่ากดโพสต์แล้วสำเร็จ/ล้ม/ถูกข้าม + worker ออนไลน์ไหม
export type AutopostRunRow = {
  id: string;
  account: string | null;
  status: string;
  worker_id: string | null;
  error: string | null;
  message: string | null;
  requested_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};
export type AutopostLogRow = { created_at: string; level: string; message: string };
export type AutopostActivity = {
  runs: AutopostRunRow[];
  logs: AutopostLogRow[];
  worker_last_seen: string | null; // เวลาล่าสุดที่ worker แตะคิว (ประเมินว่า online ไหม)
  queued: number;
  running: number;
};

export async function autopostActivity(): Promise<AutopostActivity | null> {
  try {
    const runs = await q<AutopostRunRow>(
      `SELECT r.id, u.name AS account, r.status, r.worker_id, r.error, r.message, r.requested_by,
              r.created_at, r.started_at, r.finished_at
         FROM ${AP}.post_run_queue r
         LEFT JOIN ${AP}.users u ON u.id = r.user_id
        ORDER BY r.created_at DESC LIMIT 8`,
    );
    const logs = await q<AutopostLogRow>(
      `SELECT created_at, level, message FROM ${AP}.run_logs
        ORDER BY created_at DESC LIMIT 15`,
    );
    const agg = await q<{ worker_last_seen: string | null; queued: number; running: number }>(
      `SELECT max(GREATEST(started_at, created_at)) FILTER (WHERE worker_id IS NOT NULL) AS worker_last_seen,
              count(*) FILTER (WHERE status='queued')::int AS queued,
              count(*) FILTER (WHERE status='running')::int AS running
         FROM ${AP}.post_run_queue`,
    );
    return {
      runs,
      logs,
      worker_last_seen: agg[0]?.worker_last_seen ?? null,
      queued: agg[0]?.queued ?? 0,
      running: agg[0]?.running ?? 0,
    };
  } catch {
    return null;
  }
}

// --- Pin บัญชี FB → เครื่อง (กันบัญชีสลับ IP/เครื่อง โดยไม่ต้องใช้ proxy) ---
export type FbAccountPin = { id: string; label: string; preferred_worker: string | null };

/** บัญชี FB + เครื่องที่ผูกไว้ (สำหรับ panel pin). guarded. */
export async function listFbAccountPins(): Promise<FbAccountPin[]> {
  try {
    await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS preferred_worker VARCHAR(255)`);
    return await q<FbAccountPin>(
      `SELECT id, COALESCE(NULLIF(TRIM(name), ''), env_key, id) AS label, preferred_worker
         FROM ${AP}.users
        ORDER BY label`,
    );
  } catch {
    return [];
  }
}

/** ชื่อเครื่อง (worker_name) ที่เคยเห็นในระบบ — จาก worker_id ตัด -pid ท้ายออก. ไว้ทำ datalist. */
export async function knownWorkerNames(): Promise<string[]> {
  try {
    const rows = await q<{ name: string }>(
      `SELECT DISTINCT regexp_replace(worker_id, '-[0-9]+$', '') AS name
         FROM ${AP}.post_run_queue
        WHERE worker_id IS NOT NULL AND TRIM(worker_id) <> ''
        ORDER BY name LIMIT 20`,
    );
    return rows.map((r) => r.name).filter(Boolean);
  } catch {
    return [];
  }
}

/** ตั้ง/ล้าง pin ของบัญชี (worker ว่าง = ปลด pin ให้เครื่องไหนก็หยิบได้). */
/**
 * ทดลองโพสต์รูปอย่างเดียว แล้วคอมเมนต์แคปชันใต้โพสต์ (autopost/server/caption-comment.js · 29 พ.ย. 2569)
 * คอลัมน์สร้างครั้งแรกที่กดเปิด — รอล็อกไม่เกิน 3 วิ (ตาราง users เครื่องโพสต์อ่านอยู่)
 */
export type CaptionTestRow = {
  /** true = โพสต์รูปอย่างเดียว แคปชันในคอมเมนต์ · false = โพสต์แบบเดิมในช่วงเดียวกัน */
  image_only: boolean;
  posts: number;
  commented: number;
  reactions: number;
  comments: number;
  phones: number;
};

/**
 * เทียบผลทดลองโพสต์รูปอย่างเดียว กับโพสต์แบบเดิมในช่วงเดียวกัน (ตั้งแต่โพสต์ทดลองแรก) · นับเฉพาะโพสต์ที่ขึ้นกลุ่มแล้ว
 * คอมเมนต์ = คอมเมนต์ของคนอื่นที่เก็บได้ (ไม่นับแคปชันที่เราคอมเมนต์เอง) · ยังไม่เริ่มทดลอง = null
 */
export async function captionTestResults(): Promise<{ since: string; rows: CaptionTestRow[] } | null> {
  try {
    const [start] = await q<{ since: string | null }>(
      `SELECT min(created_at) AS since FROM ${AP}.post_logs WHERE caption_comment IS NOT NULL`,
    );
    if (!start?.since) return null;
    const rows = await q<CaptionTestRow>(
      `WITH p AS (
         SELECT pl.id, (pl.caption_comment IS NOT NULL) AS image_only, (pl.caption_commented_at IS NOT NULL) AS commented,
                COALESCE(pl.reactions, 0) AS reactions
           FROM ${AP}.post_logs pl
          WHERE pl.created_at >= $1 AND pl.post_status = 'อนุมัติเเล้ว'
       )
       SELECT p.image_only, count(*)::int AS posts, count(*) FILTER (WHERE p.commented)::int AS commented,
              COALESCE(sum(p.reactions), 0)::int AS reactions, COALESCE(sum(cl.n), 0)::int AS comments,
              COALESCE(sum(cl.phones), 0)::int AS phones
         FROM p
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS n, count(*) FILTER (WHERE c.phone IS NOT NULL)::int AS phones
             FROM ${AP}.comment_leads c WHERE c.post_log_id = p.id
         ) cl ON true
        GROUP BY p.image_only`,
      [start.since],
    );
    const pick = (flag: boolean): CaptionTestRow =>
      rows.find((r) => r.image_only === flag) ?? { image_only: flag, posts: 0, commented: 0, reactions: 0, comments: 0, phones: 0 };
    return { since: start.since, rows: [pick(true), pick(false)] };
  } catch {
    return null; // ยังไม่มีคอลัมน์ = ยังไม่เคยเปิดทดลอง
  }
}

export async function setFbCaptionInComment(id: string, on: boolean): Promise<void> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '3s'`);
    await client.query(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS caption_in_comment BOOLEAN NOT NULL DEFAULT false`);
    await client.query(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS caption_comment TEXT`);
    await client.query(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS caption_commented_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS caption_comment_error TEXT`);
    await client.query(`UPDATE ${AP}.users SET caption_in_comment = $2, updated_at = now() WHERE id = $1`, [id, on]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function setFbAccountWorker(id: string, worker: string | null) {
  await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS preferred_worker VARCHAR(255)`);
  await q(`UPDATE ${AP}.users SET preferred_worker = $2, updated_at = now() WHERE id = $1`, [
    id,
    worker && worker.trim() ? worker.trim() : null,
  ]);
}

// --- รอบโพสต์ (Runs): บัญชีไหนโพสต์ที่ worker ไหน + โพสต์ลงกลุ่มไหนจริง ---
export type AutopostRunListRow = {
  id: string;
  run_id: string | null;
  account: string | null;
  user_id: string | null;
  worker_id: string | null;
  status: string;
  requested_by: string | null;
  message: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  posted: number;
  pinned_worker: string | null;
};

/** รายการรอบโพสต์ล่าสุด — เห็นว่าบัญชีไหน วิ่งที่ worker ไหน สั่งโดยใคร โพสต์ไปกี่กลุ่ม. guarded. */
export async function autopostRuns(limit = 50): Promise<AutopostRunListRow[]> {
  try {
    await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS preferred_worker VARCHAR(255)`);
    return await q<AutopostRunListRow>(
      `SELECT r.id, r.run_id, u.name AS account, r.user_id, r.worker_id, r.status,
              r.requested_by, r.message, r.error, r.created_at, r.started_at, r.finished_at,
              u.preferred_worker AS pinned_worker,
              -- post_logs ต้องมีลิงก์ ซึ่งบางรอบเก็บไม่ได้ — นับ run_logs success ของรอบนั้นด้วย เอาค่าที่มากกว่า
              GREATEST(
                COALESCE((
                  SELECT count(*)::int FROM ${AP}.post_logs pl
                   WHERE pl.run_id = r.run_id AND pl.post_link IS NOT NULL AND TRIM(pl.post_link) <> ''
                ), 0),
                COALESCE((
                  SELECT count(*)::int FROM ${AP}.run_logs rl
                   WHERE rl.run_id = r.run_id AND rl.level = 'success'
                ), 0)
              ) AS posted
         FROM ${AP}.post_run_queue r
         LEFT JOIN ${AP}.users u ON u.id = r.user_id
        ORDER BY r.created_at DESC LIMIT $1`,
      [limit],
    );
  } catch {
    return [];
  }
}

export async function autopostRun(id: string): Promise<AutopostRunListRow | null> {
  try {
    await q(`ALTER TABLE ${AP}.users ADD COLUMN IF NOT EXISTS preferred_worker VARCHAR(255)`);
    const rows = await q<AutopostRunListRow>(
      `SELECT r.id, r.run_id, u.name AS account, r.user_id, r.worker_id, r.status,
              r.requested_by, r.message, r.error, r.created_at, r.started_at, r.finished_at, 0 AS posted,
              u.preferred_worker AS pinned_worker
         FROM ${AP}.post_run_queue r
         LEFT JOIN ${AP}.users u ON u.id = r.user_id
        WHERE r.id = $1`,
      [id],
    );
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

export type AutopostRunPostRow = {
  id: string;
  job_title: string | null;
  group_name: string | null;
  group_id: string | null;
  post_link: string | null;
  post_status: string | null;
  comment_count: number;
  created_at: string;
};

/** โพสต์จริงต่อกลุ่มของรอบนี้ (จาก post_logs) — กดลิงก์ดูโพสต์บน Facebook ได้. guarded. */
export async function autopostRunPosts(runId: string): Promise<AutopostRunPostRow[]> {
  if (!runId) return [];
  try {
    return await q<AutopostRunPostRow>(
      `SELECT id, job_title, group_name, group_id, post_link, post_status,
              COALESCE(comment_count, 0) AS comment_count, created_at
         FROM ${AP}.post_logs
        WHERE run_id = $1
        ORDER BY created_at DESC`,
      [runId],
    );
  } catch {
    return [];
  }
}

// สรุป Auto-Post สำหรับหน้าภาพรวม (รวม dashboard ของ autopost เข้ามา) — guarded
export type AutopostOverview = {
  accounts: number;
  paused: number;
  over_cap: number;
  posts_today: number;
  capacity: number;
  leads_today: number;
  leads_14d: number;
};

export async function autopostOverview(): Promise<AutopostOverview | null> {
  try {
    const acc = await q<{ accounts: number; paused: number; over_cap: number; posts_today: number; capacity: number }>(
      `WITH t AS (
         SELECT u.id,
                LEAST(COALESCE(u.daily_cap, ${FB_CAP}), ${FB_CAP}) AS cap,
                (u.paused_until IS NOT NULL AND u.paused_until > now()) AS paused,
                COALESCE((
                  SELECT count(*)::int FROM ${AP}.post_logs pl
                   WHERE pl.user_id = u.id
                     AND (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date
                         = (now() AT TIME ZONE 'Asia/Bangkok')::date
                ), 0) AS used
           FROM ${AP}.users u
       )
       SELECT count(*)::int AS accounts,
              count(*) FILTER (WHERE paused)::int AS paused,
              count(*) FILTER (WHERE used >= cap)::int AS over_cap,
              COALESCE(sum(used), 0)::int AS posts_today,
              COALESCE(sum(cap), 0)::int AS capacity
         FROM t`,
    );
    if (!acc[0] || acc[0].accounts === 0) return null;
    const leads = await q<{ leads_today: number; leads_14d: number }>(
      `SELECT
         count(*) FILTER (
           WHERE (created_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date
         )::int AS leads_today,
         count(*) FILTER (WHERE created_at >= now() - interval '14 days')::int AS leads_14d
       FROM ${AP}.post_logs
       WHERE customer_phone IS NOT NULL AND customer_phone <> ''`,
    );
    return { ...acc[0], leads_today: leads[0]?.leads_today ?? 0, leads_14d: leads[0]?.leads_14d ?? 0 };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// ผลลัพธ์ & Leads — เก็บเกี่ยวเบอร์จากคอมเมนต์ (อ่านจาก post_logs ฝั่ง autopost)
// lead = เบอร์ใน customer_phone (ตัวเก็บคอมเมนต์ join ด้วย ', '); 1 โพสต์ได้หลายเบอร์
// ตัวเก็บ dedupe เบอร์ข้ามโพสต์แล้ว (เก็บโพสต์ล่าสุดของเบอร์นั้น) → นับตรง ๆ ได้
// ---------------------------------------------------------------------------
// จำนวนเบอร์ใน 1 แถว post_logs — split ด้วย ',' (ครอบทั้ง ', ' ใหม่และ ',' เก่า)
const LEAD_COUNT_SQL = `CASE WHEN NULLIF(TRIM(pl.customer_phone), '') IS NULL THEN 0
  ELSE COALESCE(array_length(string_to_array(TRIM(pl.customer_phone), ','), 1), 0) END`;

export type LeadResultsSummary = {
  leads_total: number;
  leads_today: number;
  leads_7d: number;
  posts_with_leads: number;
  posts_total: number;
  top_position: string | null;
  top_position_leads: number;
};

/** สรุปภาพรวมผลลัพธ์ leads (การ์ดบนสุดของหน้าผลลัพธ์). guarded — null ถ้า schema ไม่พร้อม. */
export async function leadResultsSummary(): Promise<LeadResultsSummary | null> {
  try {
    const [s] = await q<Omit<LeadResultsSummary, 'top_position' | 'top_position_leads'>>(
      `SELECT
         COALESCE(sum(${LEAD_COUNT_SQL}), 0)::int AS leads_total,
         COALESCE(sum(${LEAD_COUNT_SQL}) FILTER (
           WHERE (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date
         ), 0)::int AS leads_today,
         COALESCE(sum(${LEAD_COUNT_SQL}) FILTER (WHERE pl.created_at >= now() - interval '7 days'), 0)::int AS leads_7d,
         count(*) FILTER (WHERE ${LEAD_COUNT_SQL} > 0)::int AS posts_with_leads,
         count(*)::int AS posts_total
       FROM ${AP}.post_logs pl`,
    );
    if (!s) return null;
    const [tp] = await q<{ position: string; leads: number }>(
      `SELECT COALESCE(NULLIF(TRIM(pl.job_title), ''), 'ไม่ระบุตำแหน่ง') AS position,
              COALESCE(sum(${LEAD_COUNT_SQL}), 0)::int AS leads
         FROM ${AP}.post_logs pl
        GROUP BY 1 ORDER BY leads DESC NULLS LAST LIMIT 1`,
    );
    return {
      ...s,
      top_position: tp && tp.leads > 0 ? tp.position : null,
      top_position_leads: tp?.leads ?? 0,
    };
  } catch {
    return null;
  }
}

export type LeadByPosition = { position: string; leads: number; posts: number; comments: number };

/** leads แยกตามตำแหน่งงาน — บอกว่าประกาศตำแหน่งไหนดึงคนได้จริง. */
export async function leadsByPosition(limit = 12): Promise<LeadByPosition[]> {
  try {
    return await q<LeadByPosition>(
      `SELECT COALESCE(NULLIF(TRIM(pl.job_title), ''), 'ไม่ระบุตำแหน่ง') AS position,
              COALESCE(sum(${LEAD_COUNT_SQL}), 0)::int AS leads,
              count(*)::int AS posts,
              COALESCE(sum(COALESCE(pl.comment_count, 0)), 0)::int AS comments
         FROM ${AP}.post_logs pl
        GROUP BY 1
       HAVING COALESCE(sum(${LEAD_COUNT_SQL}), 0) > 0
        ORDER BY leads DESC, posts DESC
        LIMIT $1`,
      [limit],
    );
  } catch {
    return [];
  }
}

export type LeadPostRow = {
  id: string;
  job_title: string | null;
  group_name: string | null;
  account: string | null;
  post_link: string | null;
  post_status: string | null;
  comment_count: number;
  reactions: number;
  shares: number;
  lead_count: number;
  phones: string | null; // customer_phone ดิบ (คั่น ', ') — แยกเป็นชิปในหน้าจอ
  created_at: string;
};

/** โพสต์ที่เก็บ lead ได้ เรียงเบอร์มากสุดก่อน — เบอร์พร้อมทักกลับ (ฐานของ Lead Responder). guarded. */
export async function topLeadPosts(opts: { limit?: number; days?: number } = {}): Promise<LeadPostRow[]> {
  const { limit = 60, days } = opts;
  try {
    // reactions/shares เป็น runtime migration ของ autopost — ensure ก่อนกัน query ล้มทั้งก้อน
    await q(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS reactions INT DEFAULT 0`);
    await q(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS shares INT DEFAULT 0`);
    const params: unknown[] = [];
    let filter = `WHERE ${LEAD_COUNT_SQL} > 0`;
    if (days && days > 0) {
      params.push(days);
      filter += ` AND pl.created_at >= now() - ($${params.length}::text || ' days')::interval`;
    }
    params.push(limit);
    return await q<LeadPostRow>(
      `SELECT pl.id,
              NULLIF(TRIM(pl.job_title), '') AS job_title,
              NULLIF(TRIM(pl.group_name), '') AS group_name,
              COALESCE(NULLIF(TRIM(u.name), ''), NULLIF(TRIM(pl.poster_name), '')) AS account,
              pl.post_link,
              pl.post_status,
              COALESCE(pl.comment_count, 0) AS comment_count,
              COALESCE(pl.reactions, 0) AS reactions,
              COALESCE(pl.shares, 0) AS shares,
              ${LEAD_COUNT_SQL} AS lead_count,
              pl.customer_phone AS phones,
              pl.created_at
         FROM ${AP}.post_logs pl
         LEFT JOIN ${AP}.users u ON u.id = pl.user_id
        ${filter}
        ORDER BY lead_count DESC, pl.created_at DESC
        LIMIT $${params.length}`,
      params,
    );
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Weekly Report — สรุปผลรายสัปดาห์ส่งหัวหน้า (โพสต์ · lead · ผู้สมัคร · แคมเปญ)
// หน้าต่าง = 7 วันย้อนหลัง (เลื่อน offset สัปดาห์ได้) เทียบกับ 7 วันก่อนหน้า (WoW)
// crosses schemas: post_logs (AP) + candidate_sources/campaign_posts (candidate schema)
// ---------------------------------------------------------------------------
export type ReportMetric = { value: number; prev: number };
export type WeeklyReport = {
  from: string;
  to: string;
  offset: number;
  posts: ReportMetric;
  leads: ReportMetric;
  candidates: ReportMetric;
  campaigns: ReportMetric;
  byPosition: { position: string; leads: number; posts: number }[];
  byDay: { day: string; posts: number; leads: number }[];
  topPosts: LeadPostRow[];
};

export async function weeklyReport(offset = 0): Promise<WeeklyReport | null> {
  const off = Math.max(0, Math.min(52, Math.floor(offset || 0)));
  const DAY = 86_400_000;
  const wEnd = new Date(Date.now() - off * 7 * DAY);
  const wStart = new Date(wEnd.getTime() - 7 * DAY);
  const pStart = new Date(wStart.getTime() - 7 * DAY);
  const [P, W, E] = [pStart.toISOString(), wStart.toISOString(), wEnd.toISOString()];

  // โพสต์ + lead (cur/prev) — ตัวหลัก; ถ้าอ่านไม่ได้ถือว่าไม่มีข้อมูลรายงาน
  let posts: ReportMetric;
  let leads: ReportMetric;
  try {
    await q(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS reactions INT DEFAULT 0`);
    await q(`ALTER TABLE ${AP}.post_logs ADD COLUMN IF NOT EXISTS shares INT DEFAULT 0`);
    const [row] = await q<{ posts: number; posts_prev: number; leads: number; leads_prev: number }>(
      `SELECT
         count(*) FILTER (WHERE pl.created_at >= $2 AND pl.created_at < $3)::int AS posts,
         count(*) FILTER (WHERE pl.created_at >= $1 AND pl.created_at < $2)::int AS posts_prev,
         COALESCE(sum(${LEAD_COUNT_SQL}) FILTER (WHERE pl.created_at >= $2 AND pl.created_at < $3), 0)::int AS leads,
         COALESCE(sum(${LEAD_COUNT_SQL}) FILTER (WHERE pl.created_at >= $1 AND pl.created_at < $2), 0)::int AS leads_prev
       FROM ${AP}.post_logs pl
      WHERE pl.created_at >= $1 AND pl.created_at < $3`,
      [P, W, E],
    );
    if (!row) return null;
    posts = { value: row.posts, prev: row.posts_prev };
    leads = { value: row.leads, prev: row.leads_prev };
  } catch {
    return null;
  }

  // ผู้สมัครที่ดึงได้ใหม่ (candidate_sources.first_seen_at) — guarded
  let candidates: ReportMetric = { value: 0, prev: 0 };
  try {
    const [c] = await q<{ cur: number; prev: number }>(
      `SELECT count(*) FILTER (WHERE first_seen_at >= $2 AND first_seen_at < $3)::int AS cur,
              count(*) FILTER (WHERE first_seen_at >= $1 AND first_seen_at < $2)::int AS prev
         FROM candidate_sources
        WHERE first_seen_at >= $1 AND first_seen_at < $3`,
      [P, W, E],
    );
    if (c) candidates = { value: c.cur, prev: c.prev };
  } catch {
    /* schema/สิทธิ์ไม่พร้อม — คง 0 */
  }

  // แคมเปญคอนเทนต์ที่ส่งโพสต์ (distinct campaign จาก campaign_posts) — guarded
  let campaigns: ReportMetric = { value: 0, prev: 0 };
  try {
    const [c] = await q<{ cur: number; prev: number }>(
      `SELECT count(DISTINCT campaign_id) FILTER (WHERE created_at >= $2 AND created_at < $3)::int AS cur,
              count(DISTINCT campaign_id) FILTER (WHERE created_at >= $1 AND created_at < $2)::int AS prev
         FROM campaign_posts
        WHERE created_at >= $1 AND created_at < $3`,
      [P, W, E],
    );
    if (c) campaigns = { value: c.cur, prev: c.prev };
  } catch {
    /* คง 0 */
  }

  // lead ตามตำแหน่ง + รายวัน + โพสต์เด่น (เฉพาะหน้าต่างสัปดาห์นี้)
  let byPosition: WeeklyReport['byPosition'] = [];
  let byDay: WeeklyReport['byDay'] = [];
  let topPosts: LeadPostRow[] = [];
  try {
    byPosition = await q<{ position: string; leads: number; posts: number }>(
      `SELECT COALESCE(NULLIF(TRIM(pl.job_title), ''), 'ไม่ระบุตำแหน่ง') AS position,
              COALESCE(sum(${LEAD_COUNT_SQL}), 0)::int AS leads,
              count(*)::int AS posts
         FROM ${AP}.post_logs pl
        WHERE pl.created_at >= $1 AND pl.created_at < $2
        GROUP BY 1 HAVING count(*) > 0
        ORDER BY leads DESC, posts DESC LIMIT 10`,
      [W, E],
    );
    byDay = await q<{ day: string; posts: number; leads: number }>(
      `SELECT to_char((pl.created_at AT TIME ZONE 'Asia/Bangkok')::date, 'YYYY-MM-DD') AS day,
              count(*)::int AS posts,
              COALESCE(sum(${LEAD_COUNT_SQL}), 0)::int AS leads
         FROM ${AP}.post_logs pl
        WHERE pl.created_at >= $1 AND pl.created_at < $2
        GROUP BY 1 ORDER BY 1`,
      [W, E],
    );
    topPosts = await q<LeadPostRow>(
      `SELECT pl.id,
              NULLIF(TRIM(pl.job_title), '') AS job_title,
              NULLIF(TRIM(pl.group_name), '') AS group_name,
              COALESCE(NULLIF(TRIM(u.name), ''), NULLIF(TRIM(pl.poster_name), '')) AS account,
              pl.post_link, pl.post_status,
              COALESCE(pl.comment_count, 0) AS comment_count,
              COALESCE(pl.reactions, 0) AS reactions,
              COALESCE(pl.shares, 0) AS shares,
              ${LEAD_COUNT_SQL} AS lead_count,
              pl.customer_phone AS phones,
              pl.created_at
         FROM ${AP}.post_logs pl
         LEFT JOIN ${AP}.users u ON u.id = pl.user_id
        WHERE ${LEAD_COUNT_SQL} > 0 AND pl.created_at >= $1 AND pl.created_at < $2
        ORDER BY lead_count DESC, pl.created_at DESC LIMIT 8`,
      [W, E],
    );
  } catch {
    /* คง [] */
  }

  return { from: W, to: E, offset: off, posts, leads, candidates, campaigns, byPosition, byDay, topPosts };
}

// ---------------------------------------------------------------------------
// เทรนด์ที่กำลังมา (content_trends, schema-016) — คนกรอกเทรนด์/มีมให้คอนเทนต์เกาะกระแส
// worker (orchestrator-draft) ดึงตัว active ไปใส่ตอนคิดแคปชัน/รูป
// ---------------------------------------------------------------------------
export type ContentTrend = {
  id: string;
  label: string;
  note: string | null;
  for_caption: boolean;
  for_image: boolean;
  active: boolean;
  source: 'manual' | 'discovered';
  created_at: string;
};

/** เทรนด์ทั้งหมด (จัดการบนหน้า Settings) — ระบบเสนอ (discovered) ที่ยังไม่อนุมัติขึ้นก่อน. guarded. */
export async function listContentTrends(): Promise<ContentTrend[]> {
  try {
    return await q<ContentTrend>(
      `SELECT id, label, note, for_caption, for_image, active,
              COALESCE(source, 'manual') AS source, created_at
         FROM content_trends
        ORDER BY (source = 'discovered' AND active = false) DESC, active DESC, updated_at DESC`,
    );
  } catch {
    // schema-016 ยังไม่ migrate (ไม่มีตาราง) หรือ schema-017 ยังไม่มา (ไม่มี source)
    try {
      const rows = await q<Omit<ContentTrend, 'source'>>(
        `SELECT id, label, note, for_caption, for_image, active, created_at
           FROM content_trends ORDER BY active DESC, updated_at DESC`,
      );
      return rows.map((r) => ({ ...r, source: 'manual' as const }));
    } catch {
      return [];
    }
  }
}

export async function createContentTrend(input: {
  label: string;
  note?: string | null;
  forCaption?: boolean;
  forImage?: boolean;
}): Promise<void> {
  await q(
    `INSERT INTO content_trends (label, note, for_caption, for_image)
     VALUES ($1, $2, $3, $4)`,
    [input.label.trim(), input.note?.trim() || null, input.forCaption ?? true, input.forImage ?? true],
  );
}

export async function setContentTrendActive(id: string, active: boolean): Promise<void> {
  await q(`UPDATE content_trends SET active = $2, updated_at = now() WHERE id = $1`, [id, active]);
}

export async function deleteContentTrend(id: string): Promise<void> {
  await q(`DELETE FROM content_trends WHERE id = $1`, [id]);
}

/** True when tasks are queued but no worker seems to be picking them up. */
export async function hasStaleQueuedTasks(sec = 90) {
  const rows = await q<{ n: number }>(
    `SELECT 1 AS n FROM scrape_tasks
      WHERE status='queued' AND enabled=true
        AND updated_at < now() - ($1::text || ' seconds')::interval
      LIMIT 1`,
    [String(sec)],
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Scrape tasks
// ---------------------------------------------------------------------------
export type AdjacentPlan = {
  family?: string;
  family_label?: string;
  gate?: string[];
  reason?: string;
  model?: string;
  expanded_green?: string[];
  suggested?: { yellow?: string[]; red?: string[]; excluded?: { name: string; reason: string }[] };
  filled?: number;
  target?: number;
  /** ผลลองค้นก่อนเปิดโปรไฟล์: จำนวนคนในรายการผลค้นต่อคำ (count null = ลองค้นไม่สำเร็จ) */
  probe?: { term: string; count: number | null; capped?: boolean }[];
  probe_dropped?: string[];
};

export type TaskRow = {
  id: string;
  name: string;
  connector_id: string;
  connector_label: string;
  platform: string;
  connector_available: boolean;
  connector_block_reason: string | null;
  mode: 'count' | 'date_range';
  target_count: number | null;
  updated_since: string | null;
  criteria: Record<string, unknown>;
  enabled: boolean;
  status: string;
  phase: string;
  progress_got: number;
  progress_target: number;
  last_run_at: string | null;
  last_error: string | null;
  created_at: string;
  expand_adjacent: boolean;
  adjacent_plan: AdjacentPlan | null;
  source_request_no: string | null;
  qualified_count: number;
  needs_review_count: number;
  rejected_count: number;
  assessed_total: number;
  /** Latest real candidate result or queue start. Worker heartbeats do not advance this. */
  last_progress_at: string | null;
  /** เวลาที่ Jarvis สั่งรอบล่าสุด — ยอดด้านบนนับเฉพาะคนที่เจอตั้งแต่เวลานี้ · null = งานที่สร้างเอง นับทั้งหมด */
  round_started_at: string | null;
  /** คนสั่ง: คนเปิดคำขอใน Jarvis หรือคนที่สร้างงานเองบนหน้าเว็บ (null = งานเก่าที่ไม่ได้เก็บชื่อ) */
  requested_by: string | null;
};

export async function listTasks() {
  return q<TaskRow>(
    `SELECT t.*, c.label AS connector_label, c.platform,
            CASE
              WHEN c.cooldown_until > now() THEN false
              WHEN EXISTS (
                SELECT 1 FROM scrape_tasks recent
                 WHERE recent.connector_id=c.id
                   AND recent.status='error'
                   AND recent.updated_at > now() - interval '24 hours'
                   AND (COALESCE(recent.last_error,'') ILIKE '%Resume Search Talent premium page not ready%'
                        OR COALESCE(recent.last_error,'') ILIKE '%/resumes/premium%')
              ) THEN false ELSE true END AS connector_available,
            CASE
              WHEN c.cooldown_until > now() THEN 'บัญชีนี้พักการใช้งานชั่วคราวตามข้อจำกัดของแพลตฟอร์ม'
              WHEN EXISTS (
                SELECT 1 FROM scrape_tasks recent
                 WHERE recent.connector_id=c.id
                   AND recent.status='error'
                   AND recent.updated_at > now() - interval '24 hours'
                   AND (COALESCE(recent.last_error,'') ILIKE '%Resume Search Talent premium page not ready%'
                        OR COALESCE(recent.last_error,'') ILIKE '%/resumes/premium%')
              ) THEN 'บัญชีนี้ยังไม่มีสิทธิ์ Resume Search Talent — ใช้ JobThai หรือให้ผู้ดูแลตรวจแพ็กเกจ JobBKK'
              ELSE NULL END AS connector_block_reason,
            COALESCE(s.qualified_count,0)::int AS qualified_count,
            COALESCE(s.needs_review_count,0)::int AS needs_review_count,
            COALESCE(s.rejected_count,0)::int AS rejected_count,
            COALESCE(s.assessed_total,0)::int AS assessed_total,
            rd.round_at AS round_started_at,
            GREATEST(s.last_result_at, w.started_at) AS last_progress_at,
            COALESCE(NULLIF(TRIM(jr.requested_by_name), ''), NULLIF(TRIM(t.criteria->>'created_by'), '')) AS requested_by
       FROM scrape_tasks t JOIN connectors c ON c.id = t.connector_id
       LEFT JOIN LATERAL (
         -- รอบที่สั่งล่าสุดจาก Jarvis — นับยอดเฉพาะคนที่เจอตั้งแต่รอบนี้ ให้ตรงกับใบ Jarvis และตัวค้น
         -- (นิยามเดียวกับ taskRoundStart / countTaskCandidates · 14 ธ.ค. 2569 หน้านี้ขึ้น "ครบเป้า 41/20" แต่ Jarvis 13/20)
         SELECT max(r.created_at) AS round_at
           FROM "jarvis_rm".job_posting_requests r
          WHERE t.source_request_no IS NOT NULL AND r.request_no = t.source_request_no
            AND to_jsonb(r)->>'request_type' = 'scraping'
       ) rd ON true
       LEFT JOIN LATERAL (
         SELECT count(*) FILTER (WHERE qualification_status='qualified') AS qualified_count,
                count(*) FILTER (WHERE qualification_status='needs_review') AS needs_review_count,
                count(*) FILTER (WHERE qualification_status='rejected') AS rejected_count,
                count(*) AS assessed_total,
                max(last_matched_at) AS last_result_at
           FROM scrape_task_candidates tc
          WHERE tc.task_id=t.id AND (rd.round_at IS NULL OR tc.first_matched_at >= rd.round_at)
       ) s ON true
       LEFT JOIN LATERAL (
         SELECT max(COALESCE(started_at, created_at)) AS started_at
           FROM work_queue q
          WHERE q.ref_id=t.id::text AND q.type='scrape' AND q.status IN ('queued','running')
       ) w ON true
       LEFT JOIN LATERAL (
         SELECT r.requested_by_name
           FROM "jarvis_rm".job_posting_requests r
          WHERE t.source_request_no IS NOT NULL AND r.request_no = t.source_request_no
          ORDER BY r.created_at DESC
          LIMIT 1
       ) jr ON true
      ORDER BY t.created_at DESC`,
  );
}

/** Detail route ใช้ row เดียวกับหน้ารวม เพื่อไม่ให้สถานะ/สิทธิ์ Connector คนละความจริง. */
export async function getTask(taskId: string): Promise<TaskRow | null> {
  const tasks = await listTasks();
  return tasks.find((task) => task.id === taskId) ?? null;
}

export async function insertTask(t: {
  name: string;
  connectorId: string;
  mode: 'count' | 'date_range';
  targetCount: number | null;
  updatedSince: string | null;
  criteria: Record<string, unknown>;
  status: string;
  expandAdjacent?: boolean;
}) {
  const rows = await q<{ id: string }>(
    `INSERT INTO scrape_tasks (name, connector_id, mode, target_count, updated_since, criteria,
                               status, expand_adjacent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [t.name, t.connectorId, t.mode, t.targetCount, t.updatedSince, JSON.stringify(t.criteria),
     t.status, t.expandAdjacent ?? true],
  );
  return rows[0].id;
}

/**
 * Clone a task to search ONE specific adjacent position the user picked from the
 * AI's 🟡/🔴 suggestions. The clone targets that position only and does not itself
 * re-expand (expand_adjacent=false), so it's a deliberate one-shot search.
 */
export async function createAdjacentTask(sourceTaskId: string, position: string) {
  const rows = await q<Record<string, any>>(`SELECT * FROM scrape_tasks WHERE id=$1`, [sourceTaskId]);
  const src = rows[0];
  if (!src) throw new Error(`source task not found: ${sourceTaskId}`);
  const criteria: Record<string, unknown> = { ...(src.criteria ?? {}), position };
  delete criteria.keyword; // widen: the base skill keyword would over-narrow the adjacent search
  const ins = await q<{ id: string }>(
    `INSERT INTO scrape_tasks (name, connector_id, mode, target_count, updated_since, criteria, status, expand_adjacent)
     VALUES ($1,$2,$3,$4,$5,$6,'queued',false) RETURNING id`,
    [`${src.name} · ${position}`, src.connector_id, src.mode, src.target_count, src.updated_since, JSON.stringify(criteria)],
  );
  return ins[0].id;
}

export async function queueTask(id: string) {
  await q(`UPDATE scrape_tasks SET status='queued', phase='idle', enabled=true, updated_at=now() WHERE id=$1`, [id]);
}

/**
 * Enqueue a scrape job for a task into the unified work_queue so the work-queue
 * runner (npm run worker:pool / kickWorker) picks it up. connector_key locks per
 * account ('<platform>:<connectorId>'). Skips if the task already has a live job.
 */
export async function enqueueScrapeForTask(taskId: string, ownerUser: string | null = null) {
  const rows = await q<{ connector_id: string; platform: string; criteria: Record<string, unknown> }>(
    `SELECT t.connector_id, t.criteria, c.platform
       FROM scrape_tasks t JOIN connectors c ON c.id = t.connector_id
      WHERE t.id = $1`,
    [taskId],
  );
  if (!rows[0]) throw new Error(`task not found: ${taskId}`);
  const { connector_id, platform, criteria } = rows[0];
  const connector = await getConnectorOption(connector_id);
  if (!connector || !connector.available) {
    const reason = connector?.block_reason || 'Connector นี้ยังไม่พร้อมใช้งาน';
    await q(
      `UPDATE scrape_tasks
          SET status='idle', phase='idle', last_error=$2, updated_at=now()
        WHERE id=$1 AND status <> 'running'`,
      [taskId, `ยังไม่เริ่มค้นหา: ${reason}`],
    );
    return false;
  }
  const readyWorkers = (await listWorkerHeartbeats()).filter((worker) => {
    if (!worker.online || worker.kind !== 'scraper') return false;
    const types = Array.isArray(worker.meta?.types) ? worker.meta.types.map(String) : [];
    // A resume scrape must not depend on the content/image-generation setup.
    // Temporary or dedicated scraper machines commonly have no OpenAI image key,
    // but are still fully capable of running the evidence-v1 sourcing pipeline.
    return types.includes('scrape')
      && String(worker.meta?.content_pipeline || '') === REQUIRED_CONTENT_PIPELINE;
  });
  if (readyWorkers.length === 0) {
    await q(
      `UPDATE scrape_tasks
          SET status='idle', phase='idle', last_error=$2, updated_at=now()
        WHERE id=$1 AND status <> 'running'`,
      [taskId, 'ยังไม่เริ่มค้นหา: ยังไม่มีเครื่องค้นหาผู้สมัครที่พร้อมรับงาน กรุณาเปิด Worker แล้วลองอีกครั้ง'],
    );
    return false;
  }
  // During a controlled rollout, resume scraping may be deliberately assigned
  // to one known-good machine.  Without this, an older Mac that happens to come
  // back online can win the alphabetical worker list and receive the next job.
  // เครื่องที่เลือกจาก Jarvis มาก่อนค่าตั้งของระบบ และไม่สลับไปเครื่องอื่นเอง
  const chosenWorker = String((criteria as Record<string, unknown> | null)?.preferred_worker ?? '').trim();
  if (chosenWorker) {
    const chosen = selectPreferredScrapeWorker(readyWorkers, chosenWorker);
    if (!chosen) {
      await q(
        `UPDATE scrape_tasks
            SET status='idle', phase='idle', last_error=$2, updated_at=now()
          WHERE id=$1 AND status <> 'running'`,
        [taskId, `ยังไม่เริ่มค้นหา: เครื่อง ${chosenWorker} ที่เลือกไว้ยังไม่พร้อมรับงาน (ออฟไลน์หรือยังไม่ได้เปิด Scrape)`],
      );
      return false;
    }
  }
  const configuredWorker = chosenWorker || String(process.env.SCRAPE_PREFERRED_WORKER ?? '').trim();
  // ไม่ได้เลือกเครื่อง = ไม่ผูก ตัวค้นไหนว่างก็รับ · เลือกชื่อเครื่อง = ทุก slot ของเครื่องนั้นรับได้ (ดู scrapeQueuePin)
  let placement = scrapeQueuePin(readyWorkers, configuredWorker);
  if (!placement.ready && configuredWorker && !chosenWorker) {
    // Preferred machine offline — fall back to any ready scraper so desk "รันตอนนี้" still moves.
    placement = scrapeQueuePin(readyWorkers, '');
    if (placement.ready) {
      console.warn(`[enqueue] preferred ${configuredWorker} offline — fallback to any ready scraper`);
    }
  }
  const preferredWorker = placement.pin;
  if (!placement.ready) {
    await q(
      `UPDATE scrape_tasks
          SET status='idle', phase='idle', last_error=$2, updated_at=now()
        WHERE id=$1 AND status <> 'running'`,
      [taskId, `ยังไม่เริ่มค้นหา: เครื่อง ${configuredWorker} ที่ตั้งไว้ยังไม่พร้อมรับงาน`],
    );
    return false;
  }

  // Recover stale queued jobs pinned to a dead worker so "รันตอนนี้" can move again.
  // ไม่ผูกเครื่อง ($2 null) = ไม่ทิ้งงานเดิม แค่ปลดผูกในขั้นถัดไป (คิวรอโควต้า/รอเว็บคงเวลารอเดิม)
  await q(
    `UPDATE work_queue
        SET status='error',
            finished_at=now(),
            last_error=COALESCE(last_error,'') || ' · stale queue recovered (worker offline or reassigned)'
      WHERE ref_id=$1
        AND type='scrape'
        AND status='queued'
        AND created_at < now() - interval '2 minutes'
        AND $2::text IS NOT NULL
        AND (preferred_worker IS NULL OR preferred_worker <> $2)`,
    [taskId, preferredWorker],
  );
  await q(
    `UPDATE work_queue
        SET preferred_worker=$2,
            last_error=NULL
      WHERE ref_id=$1
        AND type='scrape'
        AND status='queued'
        AND preferred_worker IS DISTINCT FROM $2`,
    [taskId, preferredWorker],
  );

  const inserted = await q<{ id: string }>(
    `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker)
     SELECT 'scrape', 'scraper', $1, $2, $3::jsonb, $4, $5
      WHERE NOT EXISTS (
        SELECT 1 FROM work_queue w WHERE w.ref_id = $2 AND w.status IN ('queued','running'))
     RETURNING id`,
    [`${platform}:${connector_id}`, taskId, JSON.stringify(criteria ?? {}), ownerUser, preferredWorker],
  );
  if (!inserted[0]) {
    const live = await q<{ id: string; status: string; preferred_worker: string | null }>(
      `SELECT id, status, preferred_worker FROM work_queue
        WHERE ref_id=$1 AND type='scrape' AND status IN ('queued','running')
        ORDER BY created_at DESC LIMIT 1`,
      [taskId],
    );
    if (live[0]?.status === 'running') {
      await q(
        `UPDATE scrape_tasks SET status='running', last_error=NULL, updated_at=now() WHERE id=$1`,
        [taskId],
      );
      return true;
    }
    if (live[0]?.status === 'queued') {
      await q(
        `UPDATE scrape_tasks
            SET status='queued', phase='idle', last_error=NULL, updated_at=now()
          WHERE id=$1`,
        [taskId],
      );
      return true;
    }
    await q(
      `UPDATE scrape_tasks
          SET status='idle', phase='idle', last_error=$2, updated_at=now()
        WHERE id=$1 AND status <> 'running'`,
      [taskId, 'ยังไม่เริ่มค้นหา: ส่งเข้าคิวไม่สำเร็จ กรุณากดรันอีกครั้ง'],
    );
    return false;
  }
  await q(
    `UPDATE scrape_tasks
        SET status='queued', phase='idle', last_error=NULL, updated_at=now()
      WHERE id=$1 AND status <> 'running'`,
    [taskId],
  );
  return true;
}

/**
 * แก้เกณฑ์การค้นของ task หลังสร้าง (ก่อนรัน/หลังจบ — ห้ามแก้ตอนกำลังวิ่ง)
 * ฟอร์ม prefill ค่าเดิม: ช่องที่ลบว่าง = เอาเกณฑ์นั้นออก
 */
export async function updateScrapeTaskCriteria(
  id: string,
  patch: { position?: string; keyword?: string; province?: string; targetCount?: number | null },
) {
  const rows = await q<{ criteria: Record<string, unknown>; status: string }>(
    `SELECT criteria, status FROM scrape_tasks WHERE id = $1`,
    [id],
  );
  if (!rows[0]) throw new Error(`task not found: ${id}`);
  if (rows[0].status === 'running') throw new Error('งานกำลังวิ่งอยู่ — รอจบก่อนแล้วค่อยแก้');
  const criteria = { ...(rows[0].criteria ?? {}) };
  const setOrDelete = (k: string, v?: string) => {
    const s = String(v ?? '').trim();
    if (s) criteria[k] = s;
    else delete criteria[k];
  };
  setOrDelete('position', patch.position);
  setOrDelete('keyword', patch.keyword);
  setOrDelete('province', patch.province);
  await q(
    `UPDATE scrape_tasks
        SET criteria = $2::jsonb, target_count = COALESCE($3, target_count), updated_at = now()
      WHERE id = $1 AND status <> 'running'`,
    [id, JSON.stringify(criteria), patch.targetCount ?? null],
  );
}

export async function setTaskEnabled(id: string, enabled: boolean) {
  await q('UPDATE scrape_tasks SET enabled=$2, updated_at=now() WHERE id=$1', [id, enabled]);
  if (enabled) return;
  // ปิดงาน = หยุดด้วย: ยกเลิกคิวที่ยังไม่เริ่ม งานที่กำลังรัน เครื่องจะหยุดก่อนเปิดเรซูเม่ถัดไปเอง
  const cancelled = await q<{ id: string }>(
    `UPDATE work_queue SET status='error', finished_at=now(), last_error='หยุดแล้ว คนกดปิดงานนี้'
      WHERE ref_id=$1 AND type='scrape' AND status='queued'
      RETURNING id`,
    [id],
  );
  if (cancelled.length) {
    await q(
      `UPDATE scrape_tasks SET status='idle', phase='idle', last_error='หยุดแล้ว คนกดปิดงานนี้', updated_at=now()
        WHERE id=$1 AND status='queued'`,
      [id],
    );
  }
}

export async function deleteTask(id: string) {
  await q('DELETE FROM scrape_tasks WHERE id=$1', [id]);
}

/** Compact live status for polling the progress counters. */
export async function taskStatuses() {
  return q<{ id: string; status: string; phase: string; progress_got: number; progress_target: number; last_error: string | null; last_run_at: string | null; updated_at: string; qualified_count: number; needs_review_count: number; rejected_count: number; assessed_total: number; last_progress_at: string | null }>(
    `SELECT t.id, t.status, t.phase, t.progress_got, t.progress_target, t.last_error, t.last_run_at, t.updated_at,
            count(tc.candidate_id) FILTER (WHERE tc.qualification_status='qualified')::int AS qualified_count,
            count(tc.candidate_id) FILTER (WHERE tc.qualification_status='needs_review')::int AS needs_review_count,
            count(tc.candidate_id) FILTER (WHERE tc.qualification_status='rejected')::int AS rejected_count,
            count(tc.candidate_id)::int AS assessed_total,
            GREATEST(
              max(tc.last_matched_at),
              (SELECT max(COALESCE(w.started_at, w.created_at))
                 FROM work_queue w
                WHERE w.ref_id=t.id::text AND w.type='scrape' AND w.status IN ('queued','running'))
            ) AS last_progress_at
       FROM scrape_tasks t
       LEFT JOIN LATERAL (
         -- รอบที่สั่งล่าสุดจาก Jarvis — นับยอดเฉพาะคนที่เจอตั้งแต่รอบนี้ ให้ตรงกับใบ Jarvis และตัวค้น
         -- (นิยามเดียวกับ taskRoundStart / countTaskCandidates · 14 ธ.ค. 2569 หน้านี้ขึ้น "ครบเป้า 41/20" แต่ Jarvis 13/20)
         SELECT max(r.created_at) AS round_at
           FROM "jarvis_rm".job_posting_requests r
          WHERE t.source_request_no IS NOT NULL AND r.request_no = t.source_request_no
            AND to_jsonb(r)->>'request_type' = 'scraping'
       ) rd ON true
       LEFT JOIN scrape_task_candidates tc
         ON tc.task_id=t.id AND (rd.round_at IS NULL OR tc.first_matched_at >= rd.round_at)
      GROUP BY t.id, rd.round_at`,
  );
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
export async function dashboardStats() {
  // คนเดียวกันที่ซ้ำหลายแถว นับครั้งเดียว (กติกาเดียวกับหน้าผู้สมัคร)
  const hidden = (await getCandidateDuplicates()).hiddenIds;
  const [totals] = await q<{ candidates: number; sources: number; assets: number }>(
    `SELECT (SELECT count(*)::int FROM candidates WHERE id <> ALL($1::uuid[])) AS candidates,
            (SELECT count(*)::int FROM candidate_sources) AS sources,
            (SELECT count(*)::int FROM candidate_assets)  AS assets`,
    [hidden],
  );
  const byPlatform = await q<{ platform: string; n: number }>(
    `SELECT platform, count(DISTINCT candidate_id)::int n FROM candidate_sources
      WHERE candidate_id <> ALL($1::uuid[]) GROUP BY platform ORDER BY n DESC`,
    [hidden],
  );
  const [completeness] = await q<{
    total: number; with_phone: number; with_email: number; with_attachment: number; extracted: number;
  }>(
    `SELECT count(*)::int total,
            count(*) FILTER (WHERE phone IS NOT NULL AND phone <> '')::int AS with_phone,
            count(*) FILTER (WHERE email IS NOT NULL AND email <> '')::int AS with_email,
            (SELECT count(DISTINCT candidate_id)::int FROM candidate_assets WHERE kind='attachment') AS with_attachment,
            (SELECT count(*)::int FROM candidate_assets WHERE extract_status='success') AS extracted
       FROM candidates WHERE id <> ALL($1::uuid[])`,
    [hidden],
  );
  return { totals, byPlatform, completeness };
}

export async function recentRuns(limit = 12) {
  return q<{
    id: string; platform: string; status: string; requested: number; found: number;
    new_count: number; updated_count: number; failed: number; started_at: string;
    finished_at: string | null; connector_label: string | null;
  }>(
    `SELECT r.id, r.platform, r.status, r.requested, r.found, r.new_count, r.updated_count,
            r.failed, r.started_at, r.finished_at, c.label AS connector_label
       FROM scrape_runs r LEFT JOIN connectors c ON c.id = r.connector_id
      ORDER BY r.started_at DESC LIMIT $1`,
    [limit],
  );
}

// ---------------------------------------------------------------------------
// Content Orchestrator — ERP intake staging + campaigns
// ---------------------------------------------------------------------------
export type StagedRequest = {
  request_no: string;
  title: string | null;
  province: string | null;
  qty: number | null;
  remaining_qty: number | null;
  request_date: string | null;
  want_date_from: string | null;
  snapshot: Record<string, unknown>;
  synced_at: string;
};

/** ใบขอจาก ERP ที่ยังไม่ได้สร้าง campaign (staging). */
export async function listStagedRequests() {
  return q<StagedRequest>(
    `SELECT request_no, title, province, qty, remaining_qty, request_date, want_date_from, snapshot, synced_at
       FROM erp_open_requests
      WHERE campaign_id IS NULL
      ORDER BY request_date DESC NULLS LAST, remaining_qty DESC NULLS LAST`,
  );
}

// --- Intake จาก So Recruit: "คำขอโพสหางานใหม่" (หน้า matching กดส่งมา) ---
// อ่าน jarvis_rm.job_posting_requests (Postgres เดียวกัน คนละ schema) เฉพาะ pending
// ที่ยังไม่ได้เริ่ม campaign; LEFT JOIN erp_open_requests เผื่อ staging มีรายละเอียดใบขอเต็ม
// (ตำแหน่ง/จังหวัด/จำนวน — จะมีเมื่อ MSSQL creds มาแล้ว erp:sync วิ่ง). guarded — [] ถ้าเข้าไม่ได้.
export type PostingRequest = {
  id: string;
  request_no: string;
  request_type: 'content' | 'scraping';
  job_id: string | null;
  reason: string | null;
  notes: string | null;
  requested_by_name: string | null;
  created_at: string;
  erp_title: string | null;
  erp_province: string | null;
  erp_qty: number | null;
  erp_remaining: number | null;
  /** ข้อมูลใบขอที่ So Recruit แนบมา (migration 055 ฝั่ง jarvis) — ใช้ทำ checklist + โปสเตอร์ */
  job_snapshot: Record<string, unknown> | null;
};

export async function listSoRecruitPostingRequests(): Promise<PostingRequest[]> {
  try {
    const rows = await q<PostingRequest & {
      erp_snapshot: Record<string, unknown> | null;
      job_row: Record<string, unknown> | null;
    }>(
      `SELECT r.id, r.request_no, r.job_id, r.reason, r.notes, r.requested_by_name, r.created_at,
              COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') AS request_type,
              (to_jsonb(r)->'job_snapshot') AS job_snapshot,
              e.snapshot AS erp_snapshot,
              to_jsonb(j) AS job_row,
              COALESCE(NULLIF(to_jsonb(r)->'job_snapshot'->>'position', ''),
                       e.title, NULLIF(to_jsonb(j)->>'job_description_code_1', ''),
                       NULLIF(to_jsonb(j)->>'staff_title_name', ''), j.job_type, j.unit_name) AS erp_title,
              COALESCE(NULLIF(to_jsonb(r)->'job_snapshot'->>'location', ''),
                       e.province, j.location_address) AS erp_province,
              COALESCE((to_jsonb(r)->'job_snapshot'->>'qty')::int, e.qty) AS erp_qty,
              e.remaining_qty AS erp_remaining
         FROM "jarvis_rm".job_posting_requests r
         LEFT JOIN "jarvis_rm".jobs j ON j.id::text = r.job_id
         LEFT JOIN recruit_campaigns c ON c.request_no = r.request_no
         LEFT JOIN scrape_tasks st ON st.source_request_no = r.request_no
         LEFT JOIN erp_open_requests e ON e.request_no = r.request_no
        WHERE r.status = 'pending' AND c.id IS NULL AND st.id IS NULL
        ORDER BY r.created_at DESC`,
    );
    return rows.map(({ erp_snapshot, job_row, ...row }) => ({
      ...row,
      job_snapshot: hydrateJobSnapshot(row.job_snapshot ?? {}, erp_snapshot, job_row),
    }));
  } catch {
    return []; // สคีมา/สิทธิ์ไม่พร้อม — หน้า imports โชว์ empty state
  }
}

/** ค่าที่คนแก้ก่อนรับงาน (จากฟอร์มบนการ์ด intake) — ทับข้อมูลใบขอเฉพาะช่องที่กรอก */
export type IntakeOverrides = Partial<Record<
  'position' | 'location' | 'income' | 'qty' | 'work_schedule' | 'gender' | 'age_min' | 'age_max' | 'unit_name' | 'note',
  string
>>;

/** ตัดช่องว่างออกจาก overrides — เหลือเฉพาะช่องที่คนกรอกจริง */
function cleanOverrides(ov?: IntakeOverrides): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(ov ?? {})) {
    const s = String(v ?? '').trim();
    if (s) out[k] = s;
  }
  return out;
}

export type ScrapeTaskOverrides = {
  position?: string;
  province?: string;
  target?: number;
  ageMin?: string;
  ageMax?: string;
  keyword?: string;
  industry?: string;
  education?: string;
  gender?: string;
  salaryMin?: string;
  salaryMax?: string;
};

/** สร้าง Scraping task จากคำขอ So Recruit แบบ idempotent แล้วส่ง id กลับให้ action enqueue. */
/** เป้าจากใบสั่งของ Jarvis: scrape_target ก่อน ไม่มีใช้ qty · ไม่ใช่เลขบวก = null */
export function snapshotTarget(snapshot: Record<string, unknown>): number | null {
  for (const v of [snapshot.scrape_target, snapshot.qty]) {
    const n = Math.floor(Number(v));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

export async function createScrapeTaskFromSoRecruit(
  requestNo: string,
  connectorId: string,
  overrides?: ScrapeTaskOverrides,
): Promise<string> {
  // งานเดิมของใบขอนี้ (เคยสั่งแล้ว) — Jarvis สั่งใหม่ได้ เช่น หลังถูกตีกลับ
  const existing = await q<{ id: string; status: string }>(
    `SELECT id, status FROM scrape_tasks WHERE source_request_no = $1 LIMIT 1`,
    [requestNo],
  );

  const req = await q<{
    request_type: string;
    reason: string | null;
    erp_title: string | null;
    erp_province: string | null;
    erp_qty: number | null;
    erp_remaining: number | null;
    job_snapshot: Record<string, unknown> | null;
    erp_snapshot: Record<string, unknown> | null;
    job_row: Record<string, unknown> | null;
  }>(
    `SELECT COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') AS request_type,
            r.reason,
            (to_jsonb(r)->'job_snapshot') AS job_snapshot,
            e.snapshot AS erp_snapshot,
            to_jsonb(j) AS job_row,
            COALESCE(e.title, NULLIF(to_jsonb(j)->>'job_description_code_1', ''),
                     NULLIF(to_jsonb(j)->>'staff_title_name', ''), j.job_type, j.unit_name) AS erp_title,
            COALESCE(e.province, j.location_address) AS erp_province,
            e.qty AS erp_qty, e.remaining_qty AS erp_remaining
       FROM "jarvis_rm".job_posting_requests r
       LEFT JOIN "jarvis_rm".jobs j ON j.id::text = r.job_id
       LEFT JOIN erp_open_requests e ON e.request_no = r.request_no
      WHERE r.request_no = $1 AND r.status = 'pending'
        -- ใบขอเดียวกันอาจมีทั้งคำสั่งโพสต์และคำขอ Scrap: หยิบเฉพาะแถว Scrap
        AND to_jsonb(r)->>'request_type' = 'scraping'
      LIMIT 1`,
    [requestNo],
  );
  // เรียกซ้ำหลังเริ่มไปแล้ว (ไม่มีแถวรอดำเนินการ) = คืนงานเดิม
  if (!req[0] && existing[0]) return existing[0].id;
  if (!req[0]) throw new Error(`ไม่พบคำขอ Scraping ที่รอดำเนินการ: ${requestNo}`);
  if (req[0].request_type !== 'scraping') throw new Error(`คำขอ ${requestNo} ไม่ใช่ประเภท Scraping`);

  const connector = await q<{ platform: string }>(
    `SELECT platform FROM connectors WHERE id = $1 AND enabled = true`,
    [connectorId],
  );
  if (!connector[0]) throw new Error('Connector ไม่พร้อมใช้งาน');

  // คนแก้บนการ์ดก่อนกด = ใช้ค่าที่แก้; ไม่แก้ = ใช้ตามใบขอที่ซ่อมจาก ERP/jobs แล้ว — ช่องว่างไม่ถูกเดา
  const snapshot = hydrateJobSnapshot(req[0].job_snapshot ?? {}, req[0].erp_snapshot, req[0].job_row);
  // ค้นจากเนื้องาน: แคปชั่นของคำสั่งโพสต์ใบเดียวกัน (ตัดเบอร์/ลิงก์) + ช่องข้อมูลของคำขอ Scrap
  const captionRow = await q<{ caption: string | null }>(
    `SELECT to_jsonb(r)->'job_snapshot'->>'caption' AS caption
       FROM "jarvis_rm".job_posting_requests r
      WHERE r.request_no = $1 AND to_jsonb(r)->>'request_type' = 'content'
      ORDER BY r.created_at DESC LIMIT 1`,
    [requestNo],
  ).catch(() => []);
  const descriptionFallback = jobDescriptionFromJarvis({ caption: captionRow[0]?.caption ?? '', snapshot });
  const baseCriteria = buildScrapeCriteria({
    snapshot,
    overrides: overrides ?? {},
    erpTitle: req[0].erp_title || '',
    erpProvince: req[0].erp_province || '',
    descriptionFallback,
  });
  // วางแผนคำค้นจากเนื้องานแบบเดียวกับสร้างงานเอง (ตำแหน่งในใบขอเป็นแค่คำใบ้)
  const described = baseCriteria.job_description ? { ...baseCriteria, plan_from_description: true } : baseCriteria;
  // เครื่องที่พนักงานเลือกใน Jarvis (job_snapshot.scrape_worker) — ทุกรอบของงานนี้จะรันที่เครื่องนั้น
  const rawSnapshot = (req[0].job_snapshot ?? {}) as Record<string, unknown>;
  const chosenWorker = String(rawSnapshot.scrape_worker ?? '').trim();
  const criteria = chosenWorker ? { ...described, preferred_worker: chosenWorker } : described;
  // ใบขอที่ผิดเพราะตัวใบเอง (ตำแหน่งกว้างเกิน · อายุใช้ไม่ได้) ตีกลับ Jarvis ทันทีพร้อมเหตุ ไม่รับไปแล้วค่อยล้ม
  const problems = scrapeRequestProblems(criteria);
  if (problems.length) {
    const reason = `สั่ง Scrap ไม่ได้: ${problems.join(' · ')}`;
    await rejectSoRecruitRequest(requestNo, reason, 'scraping');
    throw new Error(reason);
  }
  assertAgeRange(criteria);
  const position = criteria.position || req[0].erp_title || '';
  // เป้า = จำนวนที่คนสั่งใส่ใน Jarvis ก่อน (ช่องตัวเลขค่าเริ่ม "เหลือหา" ของใบขอ คนแก้ได้) แล้วค่อย ERP · ไม่มีเลยใช้ 20
  // เจ้าของ 15 ธ.ค. 2569: สั่งใหม่ต้องใช้จำนวนของรอบล่าสุด — เดิม ERP มาก่อน เลขที่คนพิมพ์ใน Jarvis ถูกข้าม
  const target = Math.max(1, overrides?.target || snapshotTarget(rawSnapshot) || req[0].erp_remaining || req[0].erp_qty || 20);

  let taskId: string | undefined;
  if (existing[0]) {
    // สั่งใหม่: ใช้เกณฑ์/เป้า/บัญชีจากคำสั่งล่าสุด — งานที่ยังรันอยู่ไม่แก้กลางทาง
    // กลับเป็น idle ก่อนเขียน in_progress ให้ Jarvis: ผลรอบเก่า (done/partial) ต้องไม่ปิดใบใหม่ (COMPLETE_JARVIS_SCRAPES_SQL)
    taskId = existing[0].id;
    if (!['running', 'queued'].includes(existing[0].status)) {
      await q(
        `UPDATE scrape_tasks
            SET name = $2, connector_id = $3, target_count = $4, criteria = $5::jsonb, enabled = true,
                status = 'idle', phase = 'idle', last_error = NULL, updated_at = now()
          WHERE id = $1 AND status NOT IN ('running', 'queued')`,
        [taskId, `${requestNo} · ${position || 'Scraping งาน'}`, connectorId, target, JSON.stringify(criteria)],
      );
    } else if (existing[0].status === 'queued') {
      // งานที่ยังรอคิว (ยังไม่ได้ค้นรอบนี้) ใช้เป้าจากคำสั่งล่าสุด — เกณฑ์/บัญชีคงเดิม ค้นต่อจากที่ค้างได้
      // 11 ธ.ค. 2569: สั่งใหม่ขอ 10–12 คน แต่งานที่รอคิวอยู่ยังค้นถึง 20 กินโควต้า JobThai จนเต็มกลางวัน
      await q(
        `UPDATE scrape_tasks SET target_count = $2, updated_at = now()
          WHERE id = $1 AND status = 'queued' AND target_count IS DISTINCT FROM $2`,
        [taskId, target],
      );
    }
  }
  const inserted = existing[0] ? [] : await q<{ id: string }>(
    `INSERT INTO scrape_tasks
       (name, connector_id, mode, target_count, criteria, status, enabled,
        expand_adjacent, source_request_no)
     VALUES ($1,$2,'count',$3,$4::jsonb,'queued',true,true,$5)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [`${requestNo} · ${position || 'Scraping งาน'}`, connectorId, target, JSON.stringify(criteria), requestNo],
  );
  taskId = taskId ?? inserted[0]?.id;
  if (!taskId) {
    const raced = await q<{ id: string }>(`SELECT id FROM scrape_tasks WHERE source_request_no = $1`, [requestNo]);
    taskId = raced[0]?.id;
  }
  if (!taskId) throw new Error(`สร้าง Scraping task ไม่สำเร็จ: ${requestNo}`);

  try {
    await q(
      `UPDATE "jarvis_rm".job_posting_requests
          SET status = 'in_progress', updated_at = now()
        WHERE request_no = $1 AND status = 'pending'
          AND to_jsonb(job_posting_requests)->>'request_type' = 'scraping'`,
      [requestNo],
    );
  } catch (e) {
    console.warn(`[scraping] เขียนสถานะกลับ So Recruit ไม่สำเร็จ (${requestNo}): ${(e as Error).message}`);
  }
  return taskId;
}

/** เปลี่ยนสถานะคำขอ So Recruit แบบ guarded เพื่อให้ระบบต้นทางเห็นความคืบหน้า. */
export async function setSoRecruitRequestStatus(
  requestNo: string | null,
  status: 'in_progress' | 'posted' | 'completed',
  requestType?: 'content' | 'scraping',
) {
  if (!requestNo) return;
  try {
    // ใบขอเดียวกันมีทั้งคำสั่งโพสต์และคำขอ Scrap — ระบุชนิดเพื่อไม่ให้สถานะข้ามกัน
    await q(
      `UPDATE "jarvis_rm".job_posting_requests SET status = $2, updated_at = now()
        WHERE request_no = $1
          AND ($3::text IS NULL OR COALESCE(NULLIF(to_jsonb(job_posting_requests)->>'request_type', ''), 'content') = $3)`,
      [requestNo, status, requestType ?? null],
    );
  } catch (e) {
    console.warn(`[orchestrator] เขียนสถานะกลับ So Recruit ไม่สำเร็จ (${requestNo}): ${(e as Error).message}`);
  }
}

/** ตีกลับใบขอไป So Recruit พร้อมเหตุผล (เขียนลง notes ให้ผู้ขอเห็นว่าขาดอะไร). */
export async function rejectSoRecruitRequest(
  requestNo: string | null,
  reason: string | null,
  requestType?: 'content' | 'scraping',
) {
  if (!requestNo) return;
  const note = reason ? `ตีกลับ: ${reason}` : 'ตีกลับ — ข้อมูลไม่พอ/ไม่รับงาน';
  try {
    // ใบขอเดียวกันมีทั้งคำสั่งโพสต์และคำขอ Scrap — ตีกลับเฉพาะชนิดที่กด
    await q(
      `UPDATE "jarvis_rm".job_posting_requests SET status = 'rejected', notes = $2, updated_at = now()
        WHERE request_no = $1
          AND ($3::text IS NULL OR COALESCE(NULLIF(to_jsonb(job_posting_requests)->>'request_type', ''), 'content') = $3)`,
      [requestNo, note, requestType ?? null],
    );
  } catch (e) {
    console.warn(`[orchestrator] ตีกลับใบขอ So Recruit ไม่สำเร็จ (${requestNo}): ${(e as Error).message}`);
  }
}

/**
 * แก้แคปชั่นของคำสั่งโพสต์จาก Jarvis ที่ยังไม่ได้โพสต์ แล้วเขียนกลับใบสั่งใน Jarvis
 * เก็บข้อความเดิมไว้ที่ job_snapshot.caption_original (ครั้งแรกเท่านั้น) และบันทึกว่าใครแก้เมื่อไร
 */
export async function updateJarvisPostCaption(requestNo: string, caption: string, editedBy: string | null): Promise<boolean> {
  const rows = await q<{ request_no: string }>(
    `UPDATE "jarvis_rm".job_posting_requests r
        SET job_snapshot = COALESCE(r.job_snapshot, '{}'::jsonb)
              || jsonb_build_object(
                   'caption', $2::text,
                   'caption_original', COALESCE(r.job_snapshot->'caption_original', r.job_snapshot->'caption'),
                   'caption_edited_by', $3::text,
                   'caption_edited_at', now()
                 ),
            updated_at = now()
      WHERE r.request_no = $1 AND r.status = 'pending'
        AND COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') = 'content'
      RETURNING r.request_no`,
    [requestNo, caption, editedBy],
  );
  return rows.length > 0;
}

export type CampaignRow = {
  id: string;
  request_no: string | null;
  request_snapshot?: Record<string, unknown>;
  title: string | null;
  positions: string | null;
  province: string | null;
  qty: number | null;
  remaining_qty: number | null;
  status: string;
  status_note: string | null;
  created_by: string | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
};

export async function listCampaigns() {
  return q<CampaignRow>(`SELECT * FROM recruit_campaigns ORDER BY created_at DESC`);
}

export type ContentBrainSummary = {
  learning_events: number;
  campaigns_with_evidence: number;
  collecting_patterns: number;
  proven_patterns: number;
};

export async function getContentBrainSummary(): Promise<ContentBrainSummary> {
  try {
    const rows = await q<ContentBrainSummary>(
      `SELECT
         (SELECT count(*)::int FROM content_learning_events) AS learning_events,
         (SELECT count(DISTINCT campaign_id)::int FROM content_learning_events) AS campaigns_with_evidence,
         count(*) FILTER (WHERE confidence < 1)::int AS collecting_patterns,
         count(*) FILTER (WHERE confidence >= 1)::int AS proven_patterns
       FROM content_pattern_stats`,
    );
    return rows[0] ?? { learning_events: 0, campaigns_with_evidence: 0, collecting_patterns: 0, proven_patterns: 0 };
  } catch {
    return { learning_events: 0, campaigns_with_evidence: 0, collecting_patterns: 0, proven_patterns: 0 };
  }
}

export async function getCampaign(id: string) {
  const rows = await q<CampaignRow>(`SELECT * FROM recruit_campaigns WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** สถานะ Queue ของการสร้าง Content ล่าสุด — หน้า Web ใช้อธิบายว่า
 * งานกำลังรอเครื่อง, กำลังทำ, ต้องให้คนช่วย หรือระบบขัดข้อง โดยไม่เดาจาก campaign อย่างเดียว. */
export type CampaignDraftQueueState = {
  id: string;
  status: 'queued' | 'running' | 'done' | 'needs_input' | 'error' | 'partial' | string;
  attempts: number;
  max_attempts: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  locked_at: string | null;
  last_error: string | null;
  worker_id: string | null;
};

export async function getCampaignDraftQueueState(campaignId: string): Promise<CampaignDraftQueueState | null> {
  const rows = await q<CampaignDraftQueueState>(
    `SELECT id, status, attempts, max_attempts, created_at, started_at, finished_at, locked_at, last_error, worker_id
       FROM work_queue
      WHERE ref_id = $1 AND type = 'draft'
      ORDER BY created_at DESC
      LIMIT 1`,
    [campaignId],
  );
  return rows[0] ?? null;
}

// --- Pool pre-check: มีคนใน So Recruit (jarvis_rm) สำหรับใบขอนี้หรือยัง ---
// อ่านอย่างเดียว เชื่อมด้วย jobs.request_no = campaign.request_no (ตัวเชื่อมเดียวที่มีจริง
// ในสคีมา). ไม่ตั้งกติกา matching เอง, ไม่ตัดสินใจแทนคน. guarded — null ถ้าเข้าไม่ได้.
export type SoRecruitMatch = {
  found: boolean;
  totalAssigned: number;
  jobs: { id: string; status: string | null; unit_name: string | null; location: string | null; assigned: number }[];
};

export async function soRecruitCheck(requestNo: string | null): Promise<SoRecruitMatch | null> {
  const rn = (requestNo ?? '').trim();
  if (!rn) return { found: false, totalAssigned: 0, jobs: [] };
  try {
    const jobs = await q<{ id: string; status: string | null; unit_name: string | null; location: string | null; assigned: number }>(
      `SELECT j.id, j.status, j.unit_name, j.location_address AS location,
              (SELECT count(*)::int FROM "jarvis_rm".job_assignments ja
                WHERE ja.job_id = j.id AND COALESCE(ja.status, '') <> 'cancelled') AS assigned
         FROM "jarvis_rm".jobs j
        WHERE j.request_no = $1`,
      [rn],
    );
    const totalAssigned = jobs.reduce((s, j) => s + (j.assigned ?? 0), 0);
    return { found: jobs.length > 0, totalAssigned, jobs };
  } catch {
    return null; // สคีมา/สิทธิ์ไม่พร้อม
  }
}

/** สรุปจำนวน campaign แยกตาม pipeline stage สำหรับ dashboard. */
export async function campaignStats() {
  const rows = await q<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM recruit_campaigns GROUP BY status`,
  );
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    byStatus[r.status] = r.n;
    total += r.n;
  }
  return { total, byStatus };
}

/**
 * สร้าง campaign จากใบขอ (คนกดสั่งต่อใบ) + ผูกกันสร้างซ้ำ.
 * แหล่งใบขอ 2 ทาง (เรียงตามความครบของข้อมูล):
 *   1. erp_open_requests (staging จาก MSSQL) — มีตำแหน่ง/จังหวัด/จำนวนครบ → ผูก campaign_id กันสร้างซ้ำ
 *   2. jarvis_rm.job_posting_requests (So Recruit ส่งมาจากหน้า matching) — มีแค่เลขใบขอ+เหตุผล;
 *      สร้าง campaign snapshot={source:'so_recruit',...} title=request_no แล้ว **เขียนสถานะกลับ**
 *      เป็น in_progress ให้ทีม matching เห็นว่ารับเรื่องแล้ว (guarded — พังไม่ block campaign)
 */
export async function createCampaignFromRequest(
  requestNo: string,
  createdBy: string | null,
  overrides?: IntakeOverrides,
) {
  if (!isContentGenerationEnabled()) {
    throw new Error(CONTENT_DISABLED_OPERATOR_MESSAGE);
  }
  const ov = cleanOverrides(overrides);
  const st = await q<StagedRequest>(`SELECT * FROM erp_open_requests WHERE request_no = $1`, [requestNo]);

  let snapshot: unknown;
  let title: string | null;
  let province: string | null = null;
  let qty: number | null = null;
  let remaining: number | null = null;
  let fromErp = false;
  let fromSoRecruit = false;

  if (st[0]) {
    const s = st[0];
    fromErp = true;
    // คนแก้บนการ์ด = ทับข้อมูล staging เฉพาะช่องที่กรอก (ไม่แก้ = ตามใบขอเป๊ะ)
    snapshot = Object.keys(ov).length
      ? { ...hydrateJobSnapshot(s.snapshot ?? {}), ...ov, user_edited: true }
      : hydrateJobSnapshot(s.snapshot ?? {});
    title = ov.position || s.title;
    province = ov.location || s.province;
    qty = (ov.qty ? Number(ov.qty) : null) || s.qty;
    remaining = s.remaining_qty;
  } else {
    // ไม่มีใน ERP staging → ลองหยิบจากคำขอ So Recruit
    let pr: PostingRequest[] = [];
    try {
      pr = await q<PostingRequest & { job_row: Record<string, unknown> | null }>(
        `SELECT r.id, r.request_no, r.job_id, r.reason, r.notes, r.requested_by_name, r.created_at,
                COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') AS request_type,
                (to_jsonb(r)->'job_snapshot') AS job_snapshot,
                to_jsonb(j) AS job_row,
                NULL::text AS erp_title, NULL::text AS erp_province, NULL::int AS erp_qty, NULL::int AS erp_remaining
           FROM "jarvis_rm".job_posting_requests r
           LEFT JOIN "jarvis_rm".jobs j ON j.id::text = r.job_id
          WHERE r.request_no = $1
            AND COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') = 'content'`,
        [requestNo],
      );
    } catch {
      pr = [];
    }
    if (!pr[0]) throw new Error(`ไม่พบใบขอ ${requestNo} (ทั้ง ERP staging และ So Recruit)`);
    const p = pr[0];
    if (p.request_type !== 'content') throw new Error(`คำขอ ${requestNo} ไม่ใช่ประเภท Content`);
    fromSoRecruit = true;
    // ข้อมูลที่ So Recruit แนบมากับคำขอ (job_snapshot) — ตำแหน่ง/พื้นที่/รายได้ ฯลฯ
    // merge ค่าที่คนแก้บนการ์ดทับก่อน — title/detail/poster ทั้งสายใช้ค่าที่แก้แล้วอัตโนมัติ
    const hydrated = hydrateJobSnapshot(
      p.job_snapshot ?? {},
      (p as { job_row?: Record<string, unknown> }).job_row,
    ) as Record<string, unknown>;
    const js: Record<string, unknown> = { ...hydrated, ...ov };
    const s = (k: string) => String(js[k] ?? '').trim();
    const position = s('position');
    title = position || p.request_no; // มีชื่อตำแหน่งจริง = ใช้เลย, ไม่มี = เลขใบขอ
    province = s('location') || null;
    qty = Number(js.qty) || null;
    // แปลงเป็นรูปที่ poster/caption ใช้ (campaignContext อ่าน request_name/work_addr/detail)
    const detail = [
      s('income') ? `รายได้รวม ${s('income')}` : '',
      s('work_schedule') ? `เวลางาน ${s('work_schedule')}` : '',
      s('gender') ? `เพศ ${s('gender')}` : '',
      js.age_min || js.age_max ? `อายุ ${js.age_min ?? ''}-${js.age_max ?? ''} ปี` : '',
      s('unit_name') ? `หน่วยงาน ${s('unit_name')}` : '',
      s('note'),
    ].filter(Boolean).join(' · ');
    snapshot = {
      source: 'so_recruit', job_id: p.job_id, reason: p.reason, requested_by_name: p.requested_by_name,
      ...js, request_name: position || undefined, work_addr: s('location') || undefined, detail: detail || undefined,
      ...(Object.keys(ov).length ? { user_edited: true } : {}),
    };
  }

  const ins = await q<{ id: string }>(
    `INSERT INTO recruit_campaigns (request_no, request_snapshot, title, province, qty, remaining_qty, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,'new',$7)
     ON CONFLICT (request_no) DO NOTHING
     RETURNING id`,
    [requestNo, JSON.stringify(snapshot ?? {}), title, province, qty, remaining, createdBy],
  );
  let campaignId = ins[0]?.id;
  if (!campaignId) {
    const ex = await q<{ id: string }>(`SELECT id FROM recruit_campaigns WHERE request_no = $1`, [requestNo]);
    campaignId = ex[0]?.id;
  }
  if (campaignId && fromErp) {
    await q(`UPDATE erp_open_requests SET campaign_id = $2 WHERE request_no = $1`, [requestNo, campaignId]);
  }
  if (campaignId && fromSoRecruit) {
    // เขียนสถานะกลับให้ So Recruit (guarded — ถ้าเขียนไม่ได้ก็ไม่ทำให้ campaign ล้ม)
    try {
      await q(
        `UPDATE "jarvis_rm".job_posting_requests SET status = 'in_progress', updated_at = now() WHERE request_no = $1`,
        [requestNo],
      );
    } catch (e) {
      console.warn(`[orchestrator] เขียนสถานะกลับ So Recruit ไม่สำเร็จ (${requestNo}): ${(e as Error).message}`);
    }
  }
  return campaignId;
}

export async function setCampaignStatus(id: string, status: string, note: string | null = null) {
  await q(`UPDATE recruit_campaigns SET status = $2, status_note = $3, updated_at = now() WHERE id = $1`, [id, status, note]);
}

// ส่วนผสมที่ AI ใช้คิด content (โชว์บนหน้า campaign ให้คนเห็นว่าร่างมาจากอะไร)
// query เดียวกับ orchestrator-draft ฝั่ง worker — winning 2 + losing 2 ตามตำแหน่งใกล้เคียง
export type GenIngredients = { winning: string[]; losing: string[] };

export async function contentGenIngredients(title: string | null): Promise<GenIngredients> {
  const t = String(title ?? '').trim();
  let winning: string[] = [];
  let losing: string[] = [];
  try {
    winning = (await q<{ caption: string }>(
      `SELECT cc.caption
         FROM content_winning_patterns wp
         JOIN campaign_contents cc ON cc.id = wp.sample_content_id
        WHERE cc.caption IS NOT NULL AND TRIM(cc.caption) <> ''
        ORDER BY (wp.position_family IS NOT NULL AND $1 <> '' AND wp.position_family ILIKE '%' || $1 || '%') DESC,
                 wp.engagement_score DESC NULLS LAST
        LIMIT 2`,
      [t],
    )).map((r) => r.caption);
  } catch { /* ตารางยังไม่พร้อม */ }
  try {
    losing = (await q<{ caption: string }>(
      `SELECT cc.caption
         FROM content_losing_patterns lp
         JOIN campaign_contents cc ON cc.id = lp.sample_content_id
        WHERE cc.caption IS NOT NULL AND TRIM(cc.caption) <> ''
        ORDER BY (lp.position_family IS NOT NULL AND $1 <> '' AND lp.position_family ILIKE '%' || $1 || '%') DESC,
                 lp.engagement_score ASC NULLS LAST
        LIMIT 2`,
      [t],
    )).map((r) => r.caption);
  } catch { /* schema-014 ยังไม่ migrate — ไม่มี losing */ }
  return { winning, losing };
}

export type PosterFields = {
  title: string;
  badge: string;
  location: string;
  worktime: string;
  salaryTotal: string;
  salaryBreakdown: string;
  quantity: string;
  qualifications: string[];
  benefits: string[];
  contactLine: string;
  imageSide: 'left' | 'right';
  templateId?: string;
  templateVersion?: number;
  brandRuleVersion?: number;
  logoVariant?: 'people-navy' | 'so-red';
  layout?: PosterLayout;
  extras?: import('../../src/core/poster-template.js').PosterExtra[];
};

export type ContentRow = {
  id: string;
  campaign_id: string;
  version: number;
  platform: string;
  caption: string | null;
  video_brief: string | null;
  gen_model: string | null;
  status: string;
  engagement_score: number | null;
  reject_reason: string | null;
  created_at: string;
  has_image: boolean;
  has_source_image: boolean;
  image_generation_ok: boolean;
  quality_status: 'pending' | 'pass' | 'warning' | 'fail';
  quality_score: number | null;
  quality_checks: ContentQualityResult | null;
  quality_checked_at: string | null;
  poster_fields: PosterFields | null;
  /** provenance ว่าร่างนี้ AI คิดจากอะไร (schema-015) — {angles,hooks,imageStyle,style,used_winning,used_losing} */
  gen_notes: {
    generation_mode?: 'preview' | 'production';
    angles?: string[];
    hooks?: string[];
    imageStyle?: string;
    trends?: string[];
    research_keywords?: string[];
    style?: string | null;
    used_winning?: number;
    used_feedback?: number;
    used_losing?: number;
    research_model?: string;
    research_gate?: { ready?: boolean; issues?: string[]; googleEvidence?: number; facebookEvidence?: number };
    image_generation?: { ok?: boolean; provider?: string | null; model?: string | null; prompt?: string | null };
  } | null;
};

function needsPosterHydrate(row: ContentRow) {
  if (row.status !== 'draft' || !row.has_source_image) return false;
  const storedVersion = Number(row.poster_fields?.templateVersion) || 0;
  if (storedVersion !== POSTER_TEMPLATE_VERSION) return true;
  return !row.has_image;
}

async function persistDraftQuality(id: string, quality: ContentQualityResult) {
  await q(
    `UPDATE campaign_contents
        SET quality_status=$2, quality_score=$3, quality_checks=$4::jsonb, quality_checked_at=now()
      WHERE id=$1 AND status='draft'`,
    [id, quality.status, quality.score, JSON.stringify(quality)],
  );
}

async function hydrateStaleDraftPoster(row: ContentRow, campaign: CampaignRow | null) {
  if (!campaign || !needsPosterHydrate(row)) return row;
  try {
    const refreshed = await getContentImageBytes(row.id);
    return {
      ...row,
      poster_fields: refreshed?.poster_fields ?? row.poster_fields,
      has_image: Boolean(refreshed?.image_bytes || row.has_image),
    };
  } catch (error) {
    console.warn(`  [poster] ประกอบร่าง ${row.id} ตอนเปิดงานไม่สำเร็จ: ${error instanceof Error ? error.message : error}`);
    return row;
  }
}

/** ร่างคอนเทนต์ทุก version ของ campaign (ใหม่สุดก่อน). image bytes ไม่ดึงมา (สตรีมแยก). */
export async function listCampaignContents(campaignId: string) {
  try {
    const [rows, campaign] = await Promise.all([
      q<ContentRow>(
      `SELECT id, campaign_id, version, platform, caption, video_brief, gen_model, status,
              engagement_score, reject_reason, created_at, (image_bytes IS NOT NULL) AS has_image,
              (source_image_bytes IS NOT NULL) AS has_source_image, poster_fields,
              COALESCE((gen_notes->'image_generation'->>'ok')::boolean,false) AS image_generation_ok, gen_notes,
              quality_status, quality_score, quality_checks, quality_checked_at
         FROM campaign_contents WHERE campaign_id = $1 ORDER BY version DESC`,
      [campaignId],
      ),
      getCampaign(campaignId),
    ]);
    const hydrated = [];
    let hydratedOne = false;
    for (const row of rows) {
      if (!hydratedOne && needsPosterHydrate(row)) {
        hydrated.push(await hydrateStaleDraftPoster(row, campaign));
        hydratedOne = true;
      } else {
        hydrated.push(row);
      }
    }
    // ตรวจทุก version ด้วยกฎปัจจุบันทุกครั้ง ไม่เชื่อคะแนนเก่าที่อาจสร้างก่อนเพิ่ม
    // factual gate รุ่นใหม่ มิฉะนั้นร่างเก่าที่แต่งสวัสดิการ/LINE อาจยังโชว์ 100/100.
    const viewed = [];
    for (const row of hydrated) {
      if (!campaign) {
        viewed.push(row);
        continue;
      }
      try {
        const quality = evaluateContentQuality({
          campaign,
          caption: row.caption,
          posterFields: row.poster_fields ?? row.quality_checks?.posterFields ?? null,
          imageReady: row.has_image && row.image_generation_ok,
          researchGate: row.gen_notes?.research_gate ?? null,
        });
        const view = operatorFacingQuality(quality);
        if (row.status === 'draft' && (
          row.quality_status !== quality.status
          || row.quality_score !== quality.score
          || row.quality_checks?.summary !== quality.summary
        )) {
          await persistDraftQuality(row.id, quality).catch(() => {});
        }
        viewed.push({ ...row, quality_status: view.status, quality_score: view.score, quality_checks: view });
      } catch {
        viewed.push(row);
      }
    }
    return viewed;
  } catch {
    // schema-015 (gen_notes) ยังไม่ migrate — query แบบไม่มีคอลัมน์นั้น
    const rows = await q<Omit<ContentRow, 'gen_notes' | 'image_generation_ok' | 'quality_status' | 'quality_score' | 'quality_checks' | 'quality_checked_at' | 'has_source_image' | 'poster_fields'>>(
      `SELECT id, campaign_id, version, platform, caption, video_brief, gen_model, status,
              engagement_score, reject_reason, created_at, (image_bytes IS NOT NULL) AS has_image
         FROM campaign_contents WHERE campaign_id = $1 ORDER BY version DESC`,
      [campaignId],
    );
    return rows.map((r) => ({
      ...r,
      gen_notes: null,
      has_source_image: false,
      poster_fields: null,
      image_generation_ok: false,
      quality_status: 'pending' as const,
      quality_score: null,
      quality_checks: null,
      quality_checked_at: null,
    }));
  }
}

export async function setContentStatus(id: string, status: string, reason: string | null = null) {
  await q(`UPDATE campaign_contents SET status = $2, reject_reason = $3 WHERE id = $1`, [id, status, reason]);
}

const FEEDBACK_CODES = new Set([
  'ready', 'strong_hook', 'complete_info', 'good_visual',
  'incorrect_info', 'weak_hook', 'too_long', 'missing_details',
  'wrong_tone', 'poor_visual', 'other',
]);

/** เก็บคำตัดสินของคนเป็นข้อมูลฝึกงานถัดไป โดยแยกจากผลตอบรับหลังโพสต์จริง. */
export async function recordContentFeedback(opts: {
  campaignId: string;
  contentId: string;
  decision: 'approved' | 'rejected';
  reasonCodes: string[];
  note: string | null;
  reviewer: string | null;
}) {
  const reasonCodes = [...new Set(opts.reasonCodes.filter((code) => FEEDBACK_CODES.has(code)))];
  await q(
    `INSERT INTO content_feedback
       (campaign_id, content_id, decision, reason_codes, note, reviewer)
     VALUES ($1, $2, $3, $4::text[], $5, $6)
     ON CONFLICT (content_id, decision) DO UPDATE SET
       reason_codes=EXCLUDED.reason_codes, note=EXCLUDED.note,
       reviewer=EXCLUDED.reviewer, created_at=now()`,
    [opts.campaignId, opts.contentId, opts.decision, reasonCodes, opts.note, opts.reviewer],
  );

  // สิ่งที่คนปฏิเสธต้องถูกเตือนใน prompt งานถัดไปทันที แต่ไม่ปนกับผลลัพธ์หลังโพสต์จริง.
  if (opts.decision === 'rejected') {
    const reason = [reasonCodes.join(', '), opts.note].filter(Boolean).join(' · ') || 'ผู้ตรวจไม่อนุมัติ';
    await q(
      `INSERT INTO content_losing_patterns
         (position_family, platform, sample_content_id, campaign_id, reason, source)
       SELECT rc.title, cc.platform, cc.id, rc.id, $3, 'human_feedback'
         FROM campaign_contents cc
         JOIN recruit_campaigns rc ON rc.id=cc.campaign_id
        WHERE cc.id=$1 AND rc.id=$2
       ON CONFLICT (sample_content_id) WHERE sample_content_id IS NOT NULL DO UPDATE SET
         reason=EXCLUDED.reason, source='human_feedback'`,
      [opts.contentId, opts.campaignId, reason],
    );
  }
}

/** แก้ caption ของร่างคอนเทนต์ (คนปรับข้อความก่อนอนุมัติ). แก้ได้เฉพาะที่ยังเป็น draft. */
export async function updateContentCaption(id: string, caption: string) {
  await q(`UPDATE campaign_contents SET caption = $2 WHERE id = $1 AND status = 'draft'`, [id, caption]);
}

/**
 * คนตรวจรับ Content ก่อน — ขั้นนี้ยังไม่สร้างคิว Facebook.
 * แยก "อนุมัติสื่อ" ออกจาก "กด Auto-post" เพื่อให้มีหน้าสรุป
 * จำนวนกลุ่มและบัญชีที่ใช้ก่อนมีการโพสต์จริงเสมอ.
 */
export async function approveContentForSummary(opts: {
  campaignId: string;
  contentId: string;
  reviewer: string | null;
  feedbackCode?: string;
  feedbackNote?: string | null;
}) {
  try {
    await getContentImageBytes(opts.contentId);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'ประกอบโปสเตอร์รุ่นใหม่ไม่สำเร็จ กรุณาลองใหม่');
  }
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query<{
      campaign_status: string;
      content_status: string;
      campaign: CampaignRow;
      caption: string | null;
      quality_checks: ContentQualityResult | null;
      gen_notes: Record<string, any> | null;
      has_image: boolean;
      image_generation_ok: boolean;
      poster_fields: PosterFields | null;
    }>(
      `SELECT c.status AS campaign_status, cc.status AS content_status,
              to_jsonb(c.*) AS campaign, cc.caption, cc.quality_checks, cc.gen_notes,
              cc.poster_fields, (cc.image_bytes IS NOT NULL) AS has_image,
              COALESCE((cc.gen_notes->'image_generation'->>'ok')::boolean, false) AS image_generation_ok
         FROM recruit_campaigns c
         JOIN campaign_contents cc ON cc.id = $2 AND cc.campaign_id = c.id
        WHERE c.id = $1
        FOR UPDATE OF c, cc`,
      [opts.campaignId, opts.contentId],
    );
    const row = locked.rows[0];
    if (!row || row.campaign_status !== 'pending_approval' || row.content_status !== 'draft') {
      throw new Error('Content นี้ถูกดำเนินการไปแล้ว กรุณารีเฟรชหน้า');
    }
    if (row.gen_notes?.generation_mode === 'preview') {
      throw new Error('ร่างนี้เป็น Preview ชั่วคราว ใช้ตรวจรูปและแคปชันเท่านั้น กรุณาให้ Worker สร้างร่าง Production ก่อนอนุมัติ');
    }
    const quality = evaluateContentQuality({
      campaign: row.campaign,
      caption: row.caption,
      posterFields: row.poster_fields ?? row.quality_checks?.posterFields ?? null,
      imageReady: row.has_image && row.image_generation_ok,
      researchGate: row.gen_notes?.research_gate ?? null,
    });
    await client.query(
      `UPDATE campaign_contents
          SET quality_status=$2, quality_score=$3, quality_checks=$4::jsonb, quality_checked_at=now()
        WHERE id=$1`,
      [opts.contentId, quality.status, quality.score, JSON.stringify(quality)],
    );
    if (quality.blocking) {
      throw new Error(`ยังอนุมัติไม่ได้ กรุณาแก้ข้อมูลเหล่านี้ก่อน: ${qualityFailureMessages(quality).join(' · ')}`);
    }
    const feedbackCode = FEEDBACK_CODES.has(String(opts.feedbackCode || '')) ? String(opts.feedbackCode) : 'ready';
    await client.query(`UPDATE campaign_contents SET status='approved', reject_reason=NULL WHERE id=$1`, [opts.contentId]);
    await client.query(
      `INSERT INTO content_feedback
         (campaign_id, content_id, decision, reason_codes, note, reviewer)
       VALUES ($1, $2, 'approved', ARRAY[$3]::text[], $4, $5)
       ON CONFLICT (content_id, decision) DO UPDATE SET
         reason_codes=EXCLUDED.reason_codes, note=EXCLUDED.note,
         reviewer=EXCLUDED.reviewer, created_at=now()`,
      [opts.campaignId, opts.contentId, feedbackCode, opts.feedbackNote || null, opts.reviewer],
    );
    await client.query(`UPDATE recruit_campaigns SET status='approved', status_note=NULL, updated_at=now() WHERE id=$1`, [opts.campaignId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** กลับจากหน้าสรุปมาแก้สื่อได้ ตราบใดที่ยังไม่เคยสร้างงานโพสต์จริง. */
export async function reopenContentForEditing(campaignId: string, contentId: string, editor: string | null) {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query<{
      campaign_status: string;
      content_status: string;
      has_post: boolean;
    }>(
      `SELECT c.status AS campaign_status, cc.status AS content_status,
              EXISTS(SELECT 1 FROM campaign_posts cp WHERE cp.campaign_id=c.id) AS has_post
         FROM recruit_campaigns c
         JOIN campaign_contents cc ON cc.id=$2 AND cc.campaign_id=c.id
        WHERE c.id=$1
        FOR UPDATE OF c, cc`,
      [campaignId, contentId],
    );
    const row = locked.rows[0];
    if (!row) throw new Error('ไม่พบสื่อที่ต้องการกลับมาแก้');
    if (row.has_post) throw new Error('งานนี้เริ่ม Auto-post แล้ว จึงห้ามแก้ทับสื่อที่ใช้เผยแพร่');
    if (row.campaign_status !== 'approved' || row.content_status !== 'approved') {
      throw new Error('สื่อนี้ไม่ได้อยู่หน้าสรุป กรุณารีเฟรชหน้า');
    }
    await client.query(
      `UPDATE campaign_contents
          SET status='draft',
              gen_notes=COALESCE(gen_notes,'{}'::jsonb) || $2::jsonb
        WHERE id=$1`,
      [contentId, JSON.stringify({ reopened_for_edit_at: new Date().toISOString(), reopened_for_edit_by: editor })],
    );
    await client.query(`UPDATE recruit_campaigns SET status='pending_approval', status_note='กลับมาแก้รูปและ Caption', updated_at=now() WHERE id=$1`, [campaignId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** เบอร์ที่ผู้ตรวจกรอกถือเป็นข้อมูลยืนยันล่าสุดของงาน และถูกเก็บกลับเข้า source snapshot. */
export async function confirmCampaignContactPhone(campaignId: string, value: string) {
  const phone = String(value ?? '').trim();
  const digits = phone.replace(/[^\d]/g, '');
  if (!/^0\d{8,9}$/.test(digits)) throw new Error('กรุณากรอกเบอร์โทรไทย 9–10 หลัก เช่น 02-123-4567 หรือ 081-234-5678');
  await q(
    `UPDATE recruit_campaigns
        SET request_snapshot=jsonb_set(COALESCE(request_snapshot,'{}'::jsonb), '{contact_phone}', to_jsonb($2::text), true),
            updated_at=now()
      WHERE id=$1`,
    [campaignId, phone],
  );
  return phone;
}

/** เติม/แทนบรรทัดเบอร์ใน Caption เดิม โดยเก็บข้อความสร้างสรรค์ส่วนอื่นไว้. */
export async function syncContentContactPhone(contentId: string, phone: string) {
  const rows = await q<{ caption: string | null }>(`SELECT caption FROM campaign_contents WHERE id=$1 AND status='draft'`, [contentId]);
  if (!rows[0]) throw new Error('ไม่พบร่างที่แก้ไขได้');
  const lines = String(rows[0].caption || '').split(/\r?\n/).filter((line) => !/^\s*📞\s*ติดต่อ\s*:/i.test(line));
  let index = lines.findIndex((line) => /^\s*#/.test(line));
  if (index < 0) index = lines.length;
  if (index > 0 && lines[index - 1]?.trim()) lines.splice(index, 0, '');
  lines.splice(index, 0, `📞 ติดต่อ: ${phone}`);
  await updateContentCaption(contentId, lines.join('\n').trim());
}

const cleanPosterText = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const POSTER_STANDARD_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS poster_layout_standards (
  template_id        text PRIMARY KEY,
  template_version   integer NOT NULL DEFAULT 2,
  layout             jsonb NOT NULL DEFAULT '{}'::jsonb,
  extras             jsonb NOT NULL DEFAULT '[]'::jsonb,
  image_side         text NOT NULL DEFAULT 'right',
  logo_variant       text NOT NULL DEFAULT 'people-navy',
  source_content_id  uuid REFERENCES campaign_contents(id) ON DELETE SET NULL,
  updated_by         text,
  updated_at         timestamptz NOT NULL DEFAULT now()
)`;

function isMissingRelation(error: unknown) {
  const err = error as { code?: string; message?: string };
  return err?.code === '42P01' || /does not exist/i.test(String(err?.message || ''));
}

type PgClient = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

async function ensurePosterLayoutStandardsTable(client?: PgClient) {
  if (client) {
    await client.query(POSTER_STANDARD_TABLE_SQL);
    return;
  }
  await q(POSTER_STANDARD_TABLE_SQL);
}

function rowToPosterStandard(row: {
  template_id: string;
  template_version: number;
  layout: unknown;
  extras: unknown;
  image_side: string;
  logo_variant: string;
}): PosterStandard | null {
  return normalizePosterStandard({
    templateId: row.template_id,
    templateVersion: row.template_version,
    layout: row.layout,
    extras: row.extras,
    imageSide: row.image_side,
    logoVariant: row.logo_variant,
  });
}

export type PosterLayoutStandardMeta = {
  exists: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
};

export async function getPosterLayoutStandard(templateId = POSTER_TEMPLATE_ID): Promise<PosterStandard | null> {
  const read = async () => {
    const rows = await q<{
      template_id: string;
      template_version: number;
      layout: unknown;
      extras: unknown;
      image_side: string;
      logo_variant: string;
    }>(
      `SELECT template_id, template_version, layout, extras, image_side, logo_variant
         FROM poster_layout_standards WHERE template_id = $1`,
      [templateId],
    );
    return rows[0] ? rowToPosterStandard(rows[0]) : null;
  };
  try {
    return await read();
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    try {
      await ensurePosterLayoutStandardsTable();
      return await read();
    } catch {
      return null;
    }
  }
}

export async function getPosterLayoutStandardMeta(templateId = POSTER_TEMPLATE_ID): Promise<PosterLayoutStandardMeta> {
  const read = async () => {
    const rows = await q<{ updated_at: string; updated_by: string | null }>(
      `SELECT updated_at, updated_by FROM poster_layout_standards WHERE template_id = $1`,
      [templateId],
    );
    const row = rows[0];
    return { exists: Boolean(row), updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
  };
  try {
    return await read();
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    try {
      await ensurePosterLayoutStandardsTable();
      return await read();
    } catch {
      return { exists: false, updatedAt: null, updatedBy: null };
    }
  }
}

async function upsertPosterLayoutStandardWithClient(
  client: PgClient,
  fields: PosterFields,
  contentId: string,
  editor: string | null,
) {
  const standard = posterStandardFromFields(fields);
  const packed = JSON.stringify(standard);
  if (/data:image/i.test(packed)) return false;
  const write = async () => {
    await client.query(
      `INSERT INTO poster_layout_standards
         (template_id, template_version, layout, extras, image_side, logo_variant, source_content_id, updated_by, updated_at)
       VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,now())
       ON CONFLICT (template_id) DO UPDATE SET
         template_version=EXCLUDED.template_version,
         layout=EXCLUDED.layout,
         extras=EXCLUDED.extras,
         image_side=EXCLUDED.image_side,
         logo_variant=EXCLUDED.logo_variant,
         source_content_id=EXCLUDED.source_content_id,
         updated_by=EXCLUDED.updated_by,
         updated_at=now()`,
      [
        standard.templateId,
        standard.templateVersion,
        JSON.stringify(standard.layout),
        JSON.stringify(standard.extras),
        standard.imageSide,
        standard.logoVariant,
        contentId,
        editor,
      ],
    );
  };
  try {
    await write();
    return true;
  } catch (error) {
    if (!isMissingRelation(error)) {
      console.warn('[poster-standard] บันทึกแบบมาตรฐานไม่สำเร็จ:', error instanceof Error ? error.message : error);
      return false;
    }
    try {
      await ensurePosterLayoutStandardsTable(client);
      await write();
      return true;
    } catch (retryError) {
      console.warn('[poster-standard] สร้างตารางแบบมาตรฐานไม่สำเร็จ:', retryError instanceof Error ? retryError.message : retryError);
      return false;
    }
  }
}

export async function clearPosterLayoutStandard(templateId = POSTER_TEMPLATE_ID) {
  try {
    await q(`DELETE FROM poster_layout_standards WHERE template_id = $1`, [templateId]);
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
  }
}

/** แก้ structured text แล้วประกอบ PNG ใหม่จากภาพต้นฉบับเดิม โดยตรวจ ERP ซ้ำทุกครั้ง. */
export async function updateContentPoster(
  id: string,
  input: Partial<PosterFields>,
  editor: string | null = null,
  options: { saveAsStandard?: boolean } = {},
) {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{
      status: string;
      caption: string | null;
      source_image_bytes: Buffer | null;
      source_image_mime: string | null;
      campaign: CampaignRow;
      gen_notes: Record<string, any> | null;
      poster_fields: PosterFields | null;
    }>(
      `SELECT cc.status, cc.caption, cc.source_image_bytes, cc.source_image_mime, cc.gen_notes,
              cc.poster_fields, to_jsonb(c.*) AS campaign
         FROM campaign_contents cc
         JOIN recruit_campaigns c ON c.id=cc.campaign_id
        WHERE cc.id=$1 FOR UPDATE OF cc`,
      [id],
    );
    const row = selected.rows[0];
    if (!row) throw new Error('ไม่พบร่างประกาศนี้');
    if (row.status !== 'draft') throw new Error('แก้รูปได้เฉพาะร่างที่ยังไม่อนุมัติ');
    if (!row.source_image_bytes || !row.source_image_mime) {
      throw new Error('ร่างเก่านี้ไม่มีภาพต้นฉบับ กรุณาสั่งสร้างรูปใหม่หนึ่งครั้งก่อนแก้ข้อความบนรูป');
    }

    const fields = withPosterTemplate(applyTrustedPosterFacts({
      title: cleanPosterText(input.title, 80),
      badge: cleanPosterText(input.badge || '', 40),
      location: cleanPosterText(input.location, 140),
      worktime: cleanPosterText(input.worktime, 140),
      salaryTotal: cleanPosterText(input.salaryTotal, 40),
      salaryBreakdown: cleanPosterText(input.salaryBreakdown, 160),
      quantity: cleanPosterText(input.quantity, 40),
      qualifications: (input.qualifications ?? []).map((value) => cleanPosterText(value, 90)).filter(Boolean).slice(0, 6),
      benefits: (input.benefits ?? []).map((value) => cleanPosterText(value, 70)).filter(Boolean).slice(0, 4),
      contactLine: cleanPosterText(input.contactLine, 80),
      imageSide: input.imageSide === 'left' ? 'left' : 'right',
      logoVariant: input.logoVariant === 'so-red' ? 'so-red' : 'people-navy',
      templateVersion: row.poster_fields?.templateVersion,
      layout: normalizePosterLayout(input.layout ?? row.poster_fields?.layout),
      extras: (input.extras ?? row.poster_fields?.extras ?? []).map((extra) => ({
        ...extra,
        provenance: {
          ...(extra.provenance ?? { origin: extra.kind === 'text' ? 'operator_text' : 'operator_upload', addedAt: new Date().toISOString() }),
          addedBy: extra.provenance?.addedBy || editor || undefined,
        },
      })),
    }, row.campaign)) as PosterFields;
    if (!fields.title) throw new Error('กรุณาระบุตำแหน่งบนรูป');

    const sourceUri = `data:${row.source_image_mime};base64,${row.source_image_bytes.toString('base64')}`;
    const rendered = await renderPoster(fields, sourceUri);
    if (!rendered) throw new Error('ประกอบโปสเตอร์ไม่สำเร็จ กรุณาลองใหม่');
    const researchGate = row.gen_notes?.research_gate ?? null;
    const quality = evaluateContentQuality({
      campaign: row.campaign,
      caption: row.caption,
      posterFields: fields,
      imageReady: true,
      researchGate,
    });
    const factFailures = (quality.checks || []).filter((item) => item.status === 'fail' && item.code !== 'market_research');
    if (factFailures.length) {
      throw new Error(`ยังบันทึกไม่ได้ กรุณาแก้ข้อมูลเหล่านี้ก่อน: ${factFailures.map((item) => item.message).join(' · ')}`);
    }
    const editedAt = new Date().toISOString();
    const extraNotes = (fields.extras ?? []).map((extra) => ({
      id: extra.id,
      kind: extra.kind,
      origin: extra.provenance.origin,
      filename: extra.provenance.filename || null,
      addedAt: extra.provenance.addedAt,
      addedBy: extra.provenance.addedBy || editor,
    }));
    const saveAsStandard = options.saveAsStandard === true;
    let standardSaved = false;
    if (saveAsStandard) {
      standardSaved = await upsertPosterLayoutStandardWithClient(client, fields, id, editor);
    }
    await client.query(
      `UPDATE campaign_contents
          SET image_bytes=$2, image_mime=$3, poster_fields=$4::jsonb,
              quality_status=$5, quality_score=$6, quality_checks=$7::jsonb, quality_checked_at=now(),
              gen_notes=COALESCE(gen_notes,'{}'::jsonb) || $8::jsonb
        WHERE id=$1`,
      [id, rendered.bytes, rendered.mime, JSON.stringify(fields), quality.status, quality.score,
        JSON.stringify({ ...quality, posterFields: posterFieldsForQuality(fields) }),
        JSON.stringify({
          poster_edited_at: editedAt,
          poster_edited_by: editor,
          poster_extras: extraNotes,
          poster_standard_saved: standardSaved,
        })],
    );
    await client.query('COMMIT');
    return { quality, standardSaved };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** ตรวจร่างล่าสุดกับใบขอจริง และเก็บผลไว้ให้ UI แสดงทันที. */
export async function refreshContentQuality(id: string): Promise<ContentQualityResult> {
  const rows = await q<{ caption: string | null; campaign: CampaignRow; quality_checks: ContentQualityResult | null; image_ready: boolean; gen_notes: Record<string, any> | null }>(
    `SELECT cc.caption, cc.quality_checks, cc.gen_notes, to_jsonb(c.*) AS campaign,
            (cc.image_bytes IS NOT NULL AND COALESCE((cc.gen_notes->'image_generation'->>'ok')::boolean,false)) AS image_ready
       FROM campaign_contents cc
       JOIN recruit_campaigns c ON c.id=cc.campaign_id
      WHERE cc.id=$1`,
    [id],
  );
  if (!rows[0]) throw new Error('ไม่พบร่างประกาศนี้');
  const result = evaluateContentQuality({
    campaign: rows[0].campaign,
    caption: rows[0].caption,
    posterFields: rows[0].quality_checks?.posterFields ?? null,
    imageReady: rows[0].image_ready,
    researchGate: rows[0].gen_notes?.research_gate ?? null,
  });
  await q(
    `UPDATE campaign_contents
        SET quality_status=$2, quality_score=$3, quality_checks=$4::jsonb, quality_checked_at=now()
      WHERE id=$1`,
    [id, result.status, result.score, JSON.stringify(result)],
  );
  return result;
}

/**
 * Enqueue งาน AI คิด content ให้ campaign เข้า work_queue (type='draft',
 * module='orchestrator') ให้ runner บนเครื่อง PC หยิบไปทำ. connector_key
 * 'orchestrator:<id>' ล็อกต่อ campaign กันคิดซ้ำซ้อน; ข้ามถ้ามี draft job ค้างอยู่แล้ว.
 */
export async function enqueueDraftForCampaign(campaignId: string, ownerUser: string | null = null) {
  if (!isContentGenerationEnabled()) {
    await q(
      `UPDATE recruit_campaigns
          SET status='needs_input',
              status_note=$2,
              updated_at=now()
        WHERE id=$1`,
      [campaignId, CONTENT_DISABLED_OPERATOR_MESSAGE],
    );
    return false;
  }
  const workers = await q<{ name: string }>(
    `SELECT name FROM workers
      WHERE last_seen > now() - interval '2 minutes'
        AND COALESCE(meta->'types', '[]'::jsonb) ? 'draft'
        AND ($1 = '' OR COALESCE(meta->>'build_sha', '') = $1)
        AND COALESCE(meta->>'content_pipeline', '') = $2
      ORDER BY last_seen DESC LIMIT 1`,
    [REQUIRED_WORKER_BUILD_SHA, REQUIRED_CONTENT_PIPELINE],
  );
  if (!workers[0]) {
    await q(
      `UPDATE recruit_campaigns
          SET status='needs_input',
              status_note='ยังไม่มี Worker สำหรับสร้าง Content ออนไลน์ งานจะเริ่มเองเมื่อเปิดเครื่อง Worker',
              updated_at=now()
        WHERE id=$1`,
      [campaignId],
    );
    return false;
  }
  await q(
    `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker)
     SELECT 'draft', 'orchestrator', $1, $2, '{}'::jsonb, $3, $4
      WHERE NOT EXISTS (
        SELECT 1 FROM work_queue w
         WHERE w.ref_id = $2 AND w.type = 'draft' AND w.status IN ('queued','running'))`,
    [`orchestrator:${campaignId}`, campaignId, ownerUser, workers[0].name],
  );
  return true;
}

/** image bytes ของร่างคอนเทนต์ (สตรีมผ่าน API route) — null ถ้าไม่มี. */
let posterRefreshChain: Promise<unknown> = Promise.resolve();

function enqueuePosterRefresh<T>(work: () => Promise<T>): Promise<T> {
  const run = posterRefreshChain.then(work, work);
  posterRefreshChain = run.then(() => undefined, () => undefined);
  return run;
}

/** SVG ไลฟ์ตามเทมเพลตปัจจุบัน — ใช้โชว์ตัวอย่างโดยไม่ต้องรอประกอบ PNG */
export async function getContentPosterPreview(id: string) {
  const rows = await q<{ poster_fields: PosterFields | null; has_source: boolean }>(
    `SELECT poster_fields, (source_image_bytes IS NOT NULL) AS has_source FROM campaign_contents WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  return buildPosterSvg(
    withPosterTemplate({ ...(row.poster_fields ?? {}), templateVersion: row.poster_fields?.templateVersion }),
    row.has_source ? `/api/campaign-content/${id}/source-image` : null,
    '/logo-SO.webp',
  );
}

async function recomposeStoredDraftPoster(id: string, row: {
  poster_fields: PosterFields | null;
  source_image_bytes: Buffer;
  source_image_mime: string | null;
}) {
  const meta = await q<{ campaign: CampaignRow; caption: string | null; gen_notes: Record<string, any> | null }>(
    `SELECT to_jsonb(c.*) AS campaign, cc.caption, cc.gen_notes
       FROM recruit_campaigns c
       JOIN campaign_contents cc ON cc.campaign_id = c.id
      WHERE cc.id = $1`,
    [id],
  );
  const campaign = meta[0]?.campaign ?? {};
  const fields = withPosterTemplate(applyTrustedPosterFacts({
    ...(row.poster_fields ?? {}),
    templateVersion: row.poster_fields?.templateVersion,
  }, campaign)) as PosterFields;
  const sourceUri = `data:${row.source_image_mime || 'image/png'};base64,${row.source_image_bytes.toString('base64')}`;
  const rendered = await renderPoster(fields, sourceUri);
  if (!rendered) throw new Error('ประกอบโปสเตอร์ไม่สำเร็จ กรุณาลองใหม่');
  await q(
    `UPDATE campaign_contents
        SET image_bytes=$2, image_mime=$3, poster_fields=$4::jsonb
      WHERE id=$1 AND status='draft'`,
    [id, rendered.bytes, rendered.mime, JSON.stringify(fields)],
  );
  const quality = evaluateContentQuality({
    campaign,
    caption: meta[0]?.caption,
    posterFields: fields,
    imageReady: true,
    researchGate: meta[0]?.gen_notes?.research_gate ?? null,
  });
  await persistDraftQuality(id, quality).catch(() => {});
  return { image_bytes: rendered.bytes, image_mime: rendered.mime, poster_fields: fields };
}

export async function getContentImageBytes(id: string) {
  const rows = await q<{
    image_bytes: Buffer | null;
    image_mime: string | null;
    poster_fields: PosterFields | null;
    source_image_bytes: Buffer | null;
    source_image_mime: string | null;
    status: string;
  }>(
    `SELECT image_bytes, image_mime, poster_fields, source_image_bytes, source_image_mime, status
       FROM campaign_contents WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  const sourceBytes = row.source_image_bytes;
  const storedVersion = Number(row.poster_fields?.templateVersion) || 0;
  const current = storedVersion === POSTER_TEMPLATE_VERSION;
  if (current && row.image_bytes) {
    return { image_bytes: row.image_bytes, image_mime: row.image_mime, poster_fields: row.poster_fields };
  }
  if (!sourceBytes) {
    if (current && row.image_bytes) {
      return { image_bytes: row.image_bytes, image_mime: row.image_mime, poster_fields: row.poster_fields };
    }
    if (row.image_bytes) {
      throw new Error('โปสเตอร์ยังเป็นรุ่นเก่า และไม่มีภาพต้นฉบับให้ประกอบใหม่ กรุณาสั่งสร้างรูปใหม่');
    }
    return { image_bytes: null, image_mime: row.image_mime, poster_fields: row.poster_fields };
  }
  if (row.status !== 'draft') {
    throw new Error('โปสเตอร์ที่อนุมัติแล้วยังเป็นรุ่นเก่า ห้ามส่งรูปเก่าไปโพสต์ กรุณากลับไปแก้แล้วประกอบใหม่');
  }
  try {
    return await enqueuePosterRefresh(() => recomposeStoredDraftPoster(id, {
      poster_fields: row.poster_fields,
      source_image_bytes: sourceBytes,
      source_image_mime: row.source_image_mime,
    }));
  } catch (error) {
    console.warn(`  [poster] ประกอบร่าง ${id} ตามเทมเพลตใหม่ไม่สำเร็จ: ${error instanceof Error ? error.message : error}`);
    throw new Error('ประกอบโปสเตอร์รุ่นใหม่ไม่สำเร็จ ห้ามใช้รูปเก่า กรุณาลองใหม่');
  }
}

/** ร่างคอนเทนต์ 1 แถว (caption + มีรูปไหม) สำหรับตอนอนุมัติ→โพสต์. */
export async function getContentById(id: string) {
  const rows = await q<{ id: string; campaign_id: string; caption: string | null; has_image: boolean; image_generation_ok: boolean }>(
    `SELECT id, campaign_id, caption, (image_bytes IS NOT NULL) AS has_image,
            COALESCE((gen_notes->'image_generation'->>'ok')::boolean,false) AS image_generation_ok
       FROM campaign_contents WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Orchestrator → Autopost bridge (cross-schema, DB เดียวกัน)
// ---------------------------------------------------------------------------
export type FbAccount = {
  id: string;
  label: string;
  group_count: number;
  preferred_worker: string | null;
  worker_online: boolean;
  preflight_ready: boolean;
  preflight_verified: boolean;
};

/** บัญชี Facebook ที่ตั้งไว้ในโมดูล autopost (ให้เลือกตอนอนุมัติ). guarded — [] ถ้า schema ไม่มี. */
export async function listFacebookAccounts(): Promise<FbAccount[]> {
  try {
    return await q<FbAccount>(
      `SELECT id,
              COALESCE(NULLIF(TRIM(name), ''), env_key, id) AS label,
              COALESCE(jsonb_array_length(
                CASE WHEN jsonb_typeof(group_ids::jsonb) = 'array' THEN group_ids::jsonb ELSE '[]'::jsonb END
              ), 0) AS group_count,
              preferred_worker,
              EXISTS (
                SELECT 1 FROM ${AP}.workers w
                 WHERE w.name=users.preferred_worker AND w.last_seen > now() - interval '2 minutes'
              ) AS worker_online,
              EXISTS (
                SELECT 1 FROM ${AP}.workers w
                 WHERE w.name=users.preferred_worker
                   AND w.last_seen > now() - interval '2 minutes'
                   AND COALESCE(w.meta->'capabilities', '[]'::jsonb) ? 'preflight'
                   AND ($1 = '' OR COALESCE(w.meta->>'build_sha', '') = $1)
              ) AS preflight_ready,
              EXISTS (
                SELECT 1 FROM ${AP}.post_run_queue q
                 WHERE q.user_id=users.id AND q.mode='preflight' AND q.status='completed'
                   AND q.finished_at > now() - interval '24 hours'
                   AND ($1 = '' OR COALESCE(q.worker_build_sha, '') = $1)
              ) AS preflight_verified
         FROM ${AP}.users users
        ORDER BY label`,
      [REQUIRED_WORKER_BUILD_SHA],
    );
  } catch {
    return [];
  }
}

/** ภาพต้นฉบับที่ใช้ประกอบโปสเตอร์ — สตรีมแยกจาก PNG ที่มีข้อความแล้ว เพื่อ Preview ขณะแก้ไข. */
export async function getContentSourceImageBytes(id: string) {
  const rows = await q<{ source_image_bytes: Buffer | null; source_image_mime: string | null }>(
    `SELECT source_image_bytes, source_image_mime FROM campaign_contents WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** ส่งงานตรวจ Facebook ไปยังเครื่องที่ผูกไว้ โดยเปิด browser ตรวจ session+group และไม่โพสต์จริง */
export async function enqueueFacebookPreflight(userId: string, requestedBy: string | null): Promise<string> {
  const id = autopostId();
  await q(`ALTER TABLE ${AP}.post_run_queue ADD COLUMN IF NOT EXISTS mode VARCHAR(30) NOT NULL DEFAULT 'post'`);
  const rows = await q<{ id: string; preferred_worker: string | null; group_count: number; worker_online: boolean; preflight_ready: boolean }>(
    `SELECT u.id, u.preferred_worker,
            jsonb_array_length(CASE WHEN jsonb_typeof(u.group_ids::jsonb)='array' THEN u.group_ids::jsonb ELSE '[]'::jsonb END)::int AS group_count,
            EXISTS (SELECT 1 FROM ${AP}.workers w WHERE w.name=u.preferred_worker AND w.last_seen > now() - interval '2 minutes') AS worker_online,
            EXISTS (
              SELECT 1 FROM ${AP}.workers w
               WHERE w.name=u.preferred_worker
                 AND w.last_seen > now() - interval '2 minutes'
                 AND COALESCE(w.meta->'capabilities', '[]'::jsonb) ? 'preflight'
                 AND ($2 = '' OR COALESCE(w.meta->>'build_sha', '') = $2)
            ) AS preflight_ready
       FROM ${AP}.users u WHERE u.id=$1`,
    [userId, REQUIRED_WORKER_BUILD_SHA],
  );
  const account = rows[0];
  if (!account) throw new Error('ไม่พบบัญชี Facebook');
  if (!account.preferred_worker) throw new Error('บัญชี Facebook ยังไม่ได้ผูกกับเครื่อง');
  if (!account.worker_online) throw new Error(`เครื่องที่ผูกไว้ (${account.preferred_worker}) ยังออฟไลน์`);
  if (!account.preflight_ready) throw new Error(`เครื่องที่ผูกไว้ (${account.preferred_worker}) ยังเป็นรุ่นเดิม กรุณารีเฟรช Worker ให้รองรับการทดสอบแบบไม่โพสต์จริงก่อน`);
  if (Number(account.group_count) <= 0) throw new Error('บัญชี Facebook ยังไม่ได้เลือกกลุ่มปลายทาง');
  await q(
    `INSERT INTO ${AP}.post_run_queue (id, assignment_ids, user_id, status, requested_by, message, mode)
     VALUES ($1, '[]'::jsonb, $2, 'queued', $3, $4, 'preflight')`,
    [id, userId, requestedBy || 'web-preflight', 'ตรวจ Facebook แบบไม่โพสต์จริง'],
  );
  return id;
}

function autopostId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// ---------------------------------------------------------------------------
// คำสั่งโพสต์จาก Jarvis (job_posting_requests request_type='content' ที่มี caption)
// Jarvis ส่ง caption + post_mode + group_ids มาใน job_snapshot; ระบบนี้สร้างงานโพสต์
// ใน Auto-Post ให้เมื่อคนกดโพสต์ แล้วเขียนสถานะกลับ (in_progress → posted).
// ---------------------------------------------------------------------------
export type JarvisPostOrder = {
  request_no: string;
  created_at: string;
  requested_by_name: string | null;
  jarvis_status: string;
  position: string;
  caption: string;
  /** ลิงก์สมัครที่อยู่ในข้อความ (job_snapshot.apply_link) — ตัวที่ worker แทนด้วยลิงก์ของแต่ละกลุ่ม */
  apply_link: string | null;
  /** ลิงก์สมัครแยกกลุ่มจาก Jarvis (job_snapshot.group_links) — ว่าง = ลิงก์เดียวทุกกลุ่มแบบเดิม */
  group_links: JarvisGroupLink[];
  post_mode: string;
  /** ลิงก์รูปจาก Jarvis (job_snapshot.image_url) — แบบ "ข้อความ + รูป" เท่านั้น · null = ไม่มีรูป */
  image_url: string | null;
  /** ข้อความสั้นในตัวโพสต์ (job_snapshot.short_text) — แบบ "ข้อความสั้น + คอมเมนต์" เท่านั้น · แคปชันเต็มไปคอมเมนต์ */
  post_text: string | null;
  /** พื้นหลังสีของโพสต์ข้อความสั้น (job_snapshot.post_bg · 9 ธ.ค. 2569) ลำดับพื้นหลังใน Facebook 1–8 · null = ไม่มีพื้นหลัง */
  post_bg: number | null;
  /** "รูป + คอมเมนต์" (8 ธ.ค. 2569) — โพสต์แค่รูป แคปชันเต็มไปคอมเมนต์แรก (jobs.caption_to_comment) */
  caption_to_comment: boolean;
  group_names: string[];
  issues: string[];
  account_id: string | null;
  account_label: string | null;
  /** เครื่องที่พนักงานเลือกใน Jarvis (job_snapshot.worker) — null = ใช้เครื่องที่ผูกกับบัญชี */
  target_worker: string | null;
  worker_online: boolean;
  /** ทำไมเครื่องไม่พร้อม เป็นภาษาคน — null เมื่อเครื่องพร้อม */
  worker_problem: string | null;
  /** บัญชีที่ Jarvis เลือกไว้ (อาจถูกลบไปแล้ว ถ้า account_id เป็น null) */
  requested_account_id: string | null;
  /** สลับมาจากบัญชีนี้เพราะตัวเดิมใช้ไม่ได้ (ถูกพัก/รอยืนยันตัวตน) — null = ใช้บัญชีที่เลือกไว้ */
  account_switched_from: string | null;
  job_id: string | null;
  queue_status: string | null;
  queue_at: string | null;
  /** ข้อความของรอบล่าสุด เช่น "Jarvis OPL… · ข้าม 3 กลุ่มที่เพิ่งลง" */
  queue_message: string | null;
  post_link: string | null;
  /** โพสต์ที่ worker ยืนยันว่ากดโพสต์สำเร็จ (ล่าสุดก่อน) */
  posts: JarvisPostRecord[];
  /** กลุ่มที่เลือกได้ตอนสั่งโพสต์ซ้ำ */
  repost_groups: JarvisRepostGroup[];
  /**
   * กลุ่มที่ Jarvis เลือกมาแต่ใบนี้เพิ่งลงไม่ถึง 2 วัน — สั่งได้ ระบบข้ามกลุ่มพวกนี้แล้วโพสต์ที่เหลือ
   * เดิมปฏิเสธทั้งใบด้วยข้อความ "ต้องเว้น 2 วัน" คนสั่งไม่รู้ว่าต้องทำยังไงต่อ (3 พ.ย. 2569)
   */
  recent_groups: JarvisRecentGroup[];
  /** ผลรายกลุ่มของใบนี้ (ทุกรอบรวมกัน, ผลล่าสุดของแต่ละกลุ่ม) */
  group_results: JarvisGroupResult[];
};

export type JarvisGroupLink = { group_id: string; apply_link: string; link_code: string | null };
export type JarvisPostRecord = { at: string; group_name: string; worker: string | null; ok: boolean; message: string | null };
export type JarvisGroupResult = {
  fb_group_id: string;
  name: string;
  /**
   * posted = ขึ้นในกลุ่มแล้ว · pending_approval = โพสต์แล้วรอแอดมินอนุมัติ · unconfirmed = กดโพสต์แล้วแต่ยังไม่เจอในกลุ่ม
   * failed = โพสต์ไม่สำเร็จ · waiting = ยังไม่ถึงคิว/ยังไม่สั่ง
   */
  status: 'posted' | 'pending_approval' | 'unconfirmed' | 'failed' | 'waiting';
  at: string | null;
  worker: string | null;
  error: string | null;
  post_link: string | null;
  /** สถานะในกลุ่มตามที่ worker เห็น: อนุมัติเเล้ว / รออนุมัติ */
  approval: string | null;
  comments: number | null;
  reactions: number | null;
  shares: number | null;
  collected_at: string | null;
};
export type JarvisRecentGroup = {
  id: string;
  fb_group_id: string;
  name: string;
  last_posted_at: string;
  /** โพสต์ใบนี้ลงกลุ่มนี้ได้อีกครั้งเมื่อไร */
  available_at: string;
};
export type JarvisRepostGroup = {
  id: string;
  /** Facebook group id — ใช้จับคู่กับผลรายกลุ่มของรอบโพสต์ */
  fb_group_id: string;
  name: string;
  account_label: string | null;
  /** โพสต์งานนี้ลงกลุ่มนี้ได้อีกเมื่อไร (null = ได้เลย) */
  blocked_until: string | null;
};

/** worker ข้ามคู่ งาน+กลุ่ม ที่โพสต์ไปไม่ถึงกี่วัน (POST_REPOST_MIN_GAP_DAYS ฝั่ง Auto-Post) */
export const REPOST_MIN_GAP_DAYS = 2;

const POST_MODE_LABEL: Record<string, string> = {
  caption_only: 'caption อย่างเดียว',
  caption_image: 'caption + รูป',
  image_only: 'รูปอย่างเดียว',
  short_comment: 'ข้อความสั้น + คอมเมนต์',
  short_only: 'ข้อความสั้นอย่างเดียว',
  image_comment: 'รูป + คอมเมนต์',
};
export function postModeLabel(mode: string): string {
  return POST_MODE_LABEL[mode] ?? mode;
}

/**
 * jobs.post_text (8 ธ.ค. 2569) — ข้อความสั้นของใบสั่ง "ข้อความสั้น + คอมเมนต์" · เพิ่มอย่างเดียว
 * worker อ่านตาราง jobs อยู่ ⇒ รอล็อกไม่เกิน 3 วิ ไม่ต่อคิวยาว (บทเรียน 24 พ.ย. 2569 ช่องต่อฐานเต็ม)
 */
let jobsPostTextReady = false;
async function ensureJobsPostTextColumn(): Promise<void> {
  if (jobsPostTextReady) return;
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '3s'`);
    await client.query(`ALTER TABLE ${AP}.jobs ADD COLUMN IF NOT EXISTS post_text TEXT`);
    // jobs.caption_to_comment (8 ธ.ค. 2569) — ใบสั่ง "รูป + คอมเมนต์" · เพิ่มอย่างเดียว ค่าเริ่ม false
    await client.query(`ALTER TABLE ${AP}.jobs ADD COLUMN IF NOT EXISTS caption_to_comment BOOLEAN NOT NULL DEFAULT false`);
    // jobs.post_bg (9 ธ.ค. 2569) — พื้นหลังสีของโพสต์ข้อความสั้น ลำดับ 1–8 ในหน้าสร้างโพสต์ Facebook · เพิ่มอย่างเดียว ค่าเริ่ม null
    await client.query(`ALTER TABLE ${AP}.jobs ADD COLUMN IF NOT EXISTS post_bg SMALLINT`);
    await client.query('COMMIT');
    jobsPostTextReady = true;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** id ของงาน/assignment ใน Auto-Post ที่สร้างจากใบขอ — คงที่ เพื่อกันสั่งซ้ำ */
function jarvisPostJobId(requestNo: string): string {
  return `jv-${requestNo.toLowerCase()}`;
}

type JarvisPostRow = {
  id: string;
  request_no: string;
  created_at: string;
  requested_by_name: string | null;
  status: string;
  snapshot: Record<string, unknown> | null;
};

/** บอกเป็นภาษาคนว่าทำไมเครื่องรับงานไม่ได้ — null เมื่อพร้อม */
function workerProblem(worker: string | null, online: boolean, lastSeen: string | null): string | null {
  if (online) return null;
  if (!worker) return 'ยังไม่ได้เลือกเครื่อง เลือกเครื่องใน Jarvis หรือตั้งเครื่องประจำให้บัญชีนี้';
  if (!lastSeen) return `เครื่อง ${worker} ยังไม่เคยเปิด Autopost`;
  const min = Math.max(1, Math.round((Date.now() - new Date(lastSeen).getTime()) / 60000));
  const ago = min < 60 ? `${min} นาที` : min < 1440 ? `${Math.round(min / 60)} ชั่วโมง` : `${Math.round(min / 1440)} วัน`;
  return `เครื่อง ${worker} ไม่ได้ส่งสัญญาณมา ${ago} เปิดสวิตช์ Autopost บนเครื่องนั้น`;
}

/**
 * บัญชีที่จะโพสต์ใบนี้: ถ้า Jarvis ส่ง job_snapshot.account_id มา ใช้บัญชีนั้น (ต้องผูกทุกกลุ่มที่เลือก)
 * ไม่งั้นเลือกบัญชีที่ผูกกลุ่มให้เอง
 */
/**
 * บัญชีสำรองเมื่อตัวที่เลือกไว้ใช้ไม่ได้ — เอาตัวที่ "ว่างจริง" เท่านั้น:
 * ไม่ถูกพัก · ไม่ติดยืนยันตัวตน · ยังไม่เต็มโควต้าวันนี้ แล้วเรียงเครื่องออนไลน์ก่อน
 * แล้วตัวที่เคยโดน Facebook จำกัดน้อยสุด (เจ้าของ 16 พ.ย. 2569 "เลือกบัญชีสะอาดก่อน")
 * และเลือกตัวที่ใช้โควต้าวันนี้น้อยสุด (กระจายโหลด ลดโอกาสโดน Facebook จำกัดซ้ำ)
 */
async function pickSubstituteAccount(excludeId: string | null) {
  try {
    const rows = await q<{ id: string; label: string; worker_online: boolean; group_ids: string[]; preferred_worker: string | null; worker_last_seen: string | null }>(
      `SELECT * FROM (
         SELECT u.id, COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label,
                EXISTS (SELECT 1 FROM ${AP}.workers w
                         WHERE w.name=u.preferred_worker AND w.last_seen > now() - interval '2 minutes') AS worker_online,
                COALESCE(u.group_ids::jsonb, '[]'::jsonb) AS group_ids,
                NULLIF(TRIM(u.preferred_worker), '') AS preferred_worker,
                (SELECT w.last_seen FROM ${AP}.workers w WHERE w.name = u.preferred_worker) AS worker_last_seen,
                ${fbLimitCountSql(`${AP}.run_logs`, 'u.id')} AS fb_limits,
                LEAST(COALESCE(u.daily_cap, ${FB_CAP}), ${FB_CAP})::int AS cap,
                COALESCE((SELECT count(*)::int FROM ${AP}.post_logs pl
                           WHERE pl.user_id = u.id
                             AND (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date
                                 = (now() AT TIME ZONE 'Asia/Bangkok')::date), 0) AS used_today
           FROM ${AP}.users u
          WHERE (u.paused_until IS NULL OR u.paused_until <= now())
            AND u.needs_verification_since IS NULL
            AND ($1::text IS NULL OR u.id <> $1::text)
       ) a
       WHERE a.used_today < a.cap
       ORDER BY a.worker_online DESC, a.fb_limits ASC, (a.used_today::float / NULLIF(a.cap, 0)) ASC, a.label
       LIMIT 1`,
      [excludeId],
    );
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

async function resolvePostAccount(groupIds: string[], requestedAccountId: string | null) {
  if (!requestedAccountId) {
    return { account: await pickPostAccount(groupIds), issue: null as string | null, switchedFrom: null as string | null };
  }
  const rows = await q<{ id: string; label: string; worker_online: boolean; group_ids: string[]; paused: boolean; needs_verification: boolean; preferred_worker: string | null; worker_last_seen: string | null }>(
    `SELECT u.id, COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label,
            EXISTS (SELECT 1 FROM ${AP}.workers w
                     WHERE w.name=u.preferred_worker AND w.last_seen > now() - interval '2 minutes') AS worker_online,
            COALESCE(u.group_ids::jsonb, '[]'::jsonb) AS group_ids,
            (u.paused_until IS NOT NULL AND u.paused_until > now()) AS paused,
            (u.needs_verification_since IS NOT NULL) AS needs_verification,
            NULLIF(TRIM(u.preferred_worker), '') AS preferred_worker,
            (SELECT w.last_seen FROM ${AP}.workers w WHERE w.name = u.preferred_worker) AS worker_last_seen
       FROM ${AP}.users u WHERE u.id = $1`,
    [requestedAccountId],
  );
  const account = rows[0];
  if (!account) return { account: null, issue: 'บัญชี Facebook ที่เลือกใน Jarvis ไม่มีในระบบ', switchedFrom: null };
  // บัญชีที่เลือกไว้ถูก Facebook พัก → สลับไปบัญชีที่ว่างให้เลย
  // ไม่ปล่อยให้งานค้างรอคนมากดเอง; UI บอกว่าสลับมาจากใบไหนเสมอ
  // บัญชีที่รอยืนยันตัวตน "ไม่สลับ" — คนเลือกมาเพื่อไปยืนยันที่เครื่อง (เจ้าของ 9 พ.ย. 2569: เขียว/เหลือง/แดง
  // เหลือง = เลือกได้) · เดิมสลับทุกใบ 11 ใบที่สั่งไปยืนยันเลยไปกองที่บัญชีเดียว (Diermeier Debi)
  if (account.paused) {
    const why = 'ถูก Facebook พัก';
    const sub = await pickSubstituteAccount(account.id);
    if (sub) return { account: sub, issue: null, switchedFrom: `${account.label} (${why})` };
    return { account, issue: `บัญชี ${account.label} ${why} และยังไม่มีบัญชีอื่นที่ว่าง`, switchedFrom: null };
  }
  // กลุ่มไม่ได้ผูกกับบัญชี: บัญชีที่ Jarvis เลือกโพสต์ได้ทุกกลุ่ม (worker กดเข้าร่วมกลุ่มที่ยังไม่ได้เป็นสมาชิกให้)
  return { account, issue: null, switchedFrom: null };
}

async function pickPostAccount(groupIds: string[]) {
  if (!groupIds.length) return null;
  const rows = await q<{ id: string; label: string; worker_online: boolean; group_ids: string[]; preferred_worker: string | null; worker_last_seen: string | null }>(
    `SELECT u.id, COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label,
            EXISTS (SELECT 1 FROM ${AP}.workers w
                     WHERE w.name=u.preferred_worker AND w.last_seen > now() - interval '2 minutes') AS worker_online,
            COALESCE(u.group_ids::jsonb, '[]'::jsonb) AS group_ids,
            NULLIF(TRIM(u.preferred_worker), '') AS preferred_worker,
            (SELECT w.last_seen FROM ${AP}.workers w WHERE w.name = u.preferred_worker) AS worker_last_seen
       FROM ${AP}.users u
      WHERE COALESCE(u.group_ids::jsonb, '[]'::jsonb) ?| $1::text[]
        AND (u.paused_until IS NULL OR u.paused_until <= now())
        AND u.needs_verification_since IS NULL
      ORDER BY 3 DESC, ${fbLimitCountSql(`${AP}.run_logs`, 'u.id')} ASC, label`,
    [groupIds],
  );
  return rows[0] ?? null;
}

/**
 * สรุปใบสั่งโพสต์สำหรับหน้าศูนย์งาน — ไม่ดึงคลังกลุ่ม 2,400+ และไม่ยิง ~8 query ต่อใบ
 * (listJarvisPostOrders เต็ม ๆ ทำให้หน้าเว็บค้างแล้วขึ้น 504)
 */
export async function listJarvisPostOrderSummaries(): Promise<
  { request_no: string; jarvis_status: string; created_at: string }[]
> {
  try {
    return await q<{ request_no: string; jarvis_status: string; created_at: string }>(
      `SELECT r.request_no, r.status AS jarvis_status, r.created_at
         FROM "jarvis_rm".job_posting_requests r
        WHERE COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') = 'content'
          AND to_jsonb(r)->'job_snapshot' ? 'caption'
          AND r.status IN ('pending', 'in_progress', 'posted')
          AND r.created_at > now() - interval '30 days'
        ORDER BY r.created_at DESC
        LIMIT 200`,
    );
  } catch {
    return [];
  }
}

/**
 * @param opts.requestNos โหลดเฉพาะใบเหล่านี้ — เส้นที่ Jarvis รอคำตอบ (start/status) ต้องใช้ ไม่งั้นทุกใบ × ~8 query
 *   เกิน 10 วิที่ Jarvis รอ แล้ว Jarvis บอกคนสั่งว่า "ติดต่อ So Scraping ไม่ได้" ทั้งที่ฝั่งเราทำต่อจนจบ (3 พ.ย. 2569)
 * @param opts.skipSync ข้าม sync สถานะ (worker ทำทุก 5 นาทีอยู่แล้ว) — หน้าเว็บควรส่ง true เพื่อไม่ให้ค้างถึง 504
 */
export async function listJarvisPostOrders(opts: { requestNos?: string[]; skipSync?: boolean } = {}): Promise<JarvisPostOrder[]> {
  // ใบที่จบรอบแล้ว: เปลี่ยนเป็นโพสต์แล้ว/ตีกลับ — หน้าเว็บข้ามได้; เครื่อง worker เรียกทุก 5 นาที
  if (!opts.skipSync) {
    await syncJarvisPostOrders(q, { autopostSchema: AP_SCHEMA }).catch((e) =>
      console.warn(`[jarvis] อัปเดตสถานะใบสั่งโพสต์ไม่สำเร็จ: ${(e as Error).message}`),
    );
  }
  // String(r ?? ''): ใบจากกล่องลอยใน Jarvis ไม่มีเลขใบขอ (null) — ห้ามให้ทั้งรายการล้ม
  const onlyNos = opts.requestNos ? [...new Set(opts.requestNos.map((r) => String(r ?? '').trim()).filter(Boolean))] : null;
  if (onlyNos && !onlyNos.length) return [];
  let rows: JarvisPostRow[];
  try {
    rows = await q<JarvisPostRow>(
      `SELECT r.id::text AS id, r.request_no, r.created_at, r.requested_by_name, r.status, to_jsonb(r)->'job_snapshot' AS snapshot
         FROM "jarvis_rm".job_posting_requests r
        WHERE COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') = 'content'
          AND to_jsonb(r)->'job_snapshot' ? 'caption'
          AND r.status IN ('pending', 'in_progress', 'posted')
          AND r.created_at > now() - interval '30 days'
          AND ($1::text[] IS NULL OR r.request_no = ANY($1::text[]))
        ORDER BY r.created_at DESC`,
      [onlyNos],
    );
  } catch {
    return [];
  }
  // ดึงเฉพาะกลุ่มที่ใบเหล่านี้ใช้ — ไม่ดึงคลัง 2,400+ ทั้งก้อนทุกครั้ง (ทำให้หน้าเว็บ 504)
  const snapshotGroupIds = [
    ...new Set(
      rows.flatMap((row) => {
        const s = row.snapshot ?? {};
        return Array.isArray(s.group_ids) ? s.group_ids.map(String) : [];
      }),
    ),
  ];
  const [groupRows, accountRows] = await Promise.all([
    (snapshotGroupIds.length
      ? q<{ id: string; name: string; fb_group_id: string }>(
          `SELECT g.id, g.name, g.fb_group_id FROM ${AP}.groups g
            WHERE g.id = ANY($1::text[]) OR g.fb_group_id = ANY($1::text[])
            ORDER BY g.name`,
          [snapshotGroupIds],
        )
      : onlyNos
        ? Promise.resolve([])
        : q<{ id: string; name: string; fb_group_id: string }>(
            `SELECT g.id, g.name, g.fb_group_id FROM ${AP}.groups g ORDER BY g.name`,
          )
    ).catch(() => [] as { id: string; name: string; fb_group_id: string }[]),
    q<{ label: string; group_ids: string[] }>(
      `SELECT COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label, COALESCE(u.group_ids::jsonb, '[]'::jsonb) AS group_ids
         FROM ${AP}.users u WHERE u.paused_until IS NULL OR u.paused_until <= now() ORDER BY 1`,
    ).catch(() => []),
  ]);
  const accountLabelByGroup = new Map<string, string>();
  for (const a of accountRows) {
    for (const gid of Array.isArray(a.group_ids) ? a.group_ids : []) {
      if (!accountLabelByGroup.has(String(gid))) accountLabelByGroup.set(String(gid), a.label);
    }
  }
  const groupByFb = new Map(groupRows.map((g) => [String(g.fb_group_id), g]));
  const groupNames = new Map(groupRows.map((g) => [g.id, g.name]));
  const groupNamesByFb = new Map(groupRows.map((g) => [String(g.fb_group_id), g.name]));
  // ทีละใบมี ~8 query ต่อกัน · 79 ใบเรียงคิวทีละใบ = 13 วิ ต่อการเปิดศูนย์งาน (4 พ.ย. 2569)
  // ทำหลายใบพร้อมกันเท่าจำนวน connection ใน pool (5) ลำดับผลคงเดิม
  const buildOrder = async (row: (typeof rows)[number]): Promise<JarvisPostOrder> => {
    const s = row.snapshot ?? {};
    const groupIds = Array.isArray(s.group_ids) ? s.group_ids.map(String) : [];
    const postMode = String(s.post_mode ?? 'caption_only');
    // "รูปอย่างเดียว" (17 พ.ย. 2569) = โพสต์แค่รูป ไม่มีข้อความ/ลิงก์สมัคร
    const caption = isImageOnly(postMode) ? '' : String(s.caption ?? '');
    const jobId = jarvisPostJobId(row.request_no);
    const issues = isImageOnly(postMode) ? [] : postCaptionIssues(caption);
    // รูปจาก Jarvis (17 พ.ย. 2569) — "ข้อความ + รูป" ต้องมีลิงก์รูปที่ใช้ได้ · "รูปอย่างเดียว" ยังไม่รับ
    const imageUrl = jarvisImageUrl(s.image_url);
    const modeIssue = postModeIssue(postMode, imageUrl);
    if (modeIssue) issues.push(modeIssue);
    // "ข้อความสั้น + คอมเมนต์" (Jarvis 8 ธ.ค. 2569) — ข้อความสั้นในโพสต์ แคปชันเต็มไปคอมเมนต์ · ไม่มีข้อความสั้น = ยังโพสต์ไม่ได้
    const postText = shortTextFor(postMode, s.short_text);
    if (postMode === 'short_comment' && !postText) issues.push('ใบสั่งแบบ "ข้อความสั้น + คอมเมนต์" ยังไม่มีข้อความสั้นจาก Jarvis');
    // "ข้อความสั้นอย่างเดียว" (Jarvis 8 ธ.ค. 2569) — caption คือข้อความสั้นที่จะโพสต์ ≤130 ตัว ไม่มีลิงก์/คอมเมนต์
    if (postMode === 'short_only' && caption.trim().length > 130) issues.push('ใบสั่งแบบ "ข้อความสั้นอย่างเดียว" ข้อความเกิน 130 ตัว');
    // ลิงก์สมัครแยกกลุ่ม: ข้อความต้องยังมีลิงก์เดิม ไม่งั้น worker แทนลิงก์ของกลุ่มไม่ได้ · แบบที่โพสต์ไม่มีลิงก์ = ไม่เก็บ
    const applyLink = !noApplyLink(postMode) && typeof s.apply_link === 'string' && s.apply_link.trim() ? s.apply_link.trim() : null;
    const groupLinks = noApplyLink(postMode) ? [] : parseGroupLinks(s.group_links);
    issues.push(...groupLinkIssues(caption, applyLink, groupLinks));
    if (!groupIds.length) issues.push('ยังไม่ได้เลือกกลุ่มใน Jarvis');
    const requestedAccountId = typeof s.account_id === 'string' && s.account_id.trim() ? s.account_id.trim() : null;
    const targetWorker = typeof s.worker === 'string' && s.worker.trim() ? s.worker.trim() : null;
    const targetSeen = targetWorker
      ? (
          await q<{ online: boolean; last_seen: string | null }>(
            `SELECT COALESCE(bool_or(last_seen > now() - interval '2 minutes'), false) AS online, max(last_seen) AS last_seen
               FROM ${AP}.workers WHERE lower(name)=lower($1)`,
            [targetWorker],
          ).catch(() => [{ online: false, last_seen: null }])
        )[0]
      : null;
    const targetOnline = Boolean(targetSeen?.online);
    const { account, issue: accountIssue, switchedFrom } = await resolvePostAccount(groupIds, requestedAccountId);
    if (accountIssue) issues.push(accountIssue);
    else if (groupIds.length && !account) issues.push('ไม่มีบัญชี Facebook ที่ผูกกับกลุ่มนี้');
    // รวมรอบโพสต์ซ้ำ (assignment jv-…-rN) ด้วย
    const queue = await q<{ status: string; created_at: string; message: string | null }>(
      `SELECT status, created_at, message FROM ${AP}.post_run_queue
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(assignment_ids::jsonb) a
                       WHERE a = $1 OR a LIKE $1 || '-r%')
        ORDER BY created_at DESC LIMIT 1`,
      [jobId],
    ).catch(() => []);
    // worker เขียน run_logs ต่อกลุ่ม: success = กดโพสต์สำเร็จ, warn = โพสต์ไม่สำเร็จ
    const attemptRows = await q<{ at: string; group_id: string | null; worker_id: string | null; level: string; message: string | null }>(
      `SELECT l.created_at AS at, l.group_id, pq.worker_id, l.level, l.message
         FROM ${AP}.run_logs l
         LEFT JOIN ${AP}.post_run_queue pq ON pq.run_id = l.run_id
        WHERE l.job_id = $1 AND l.group_id IS NOT NULL AND l.level IN ('success', 'warn', 'error')
        ORDER BY l.created_at DESC`,
      [jobId],
    ).catch(() => []);
    const fbName = (fb: string | null) => groupNamesByFb.get(String(fb ?? '')) ?? String(fb ?? '-');
    // worker_id = ชื่อเครื่อง-pid
    const machine = (w: string | null) => (w ? w.replace(/-\d+$/, '') : null);
    const posts: JarvisPostRecord[] = attemptRows.map((p) => ({
      at: p.at,
      group_name: fbName(p.group_id),
      worker: machine(p.worker_id),
      ok: p.level === 'success',
      message: p.level === 'success' ? null : p.message,
    }));
    const lastPostByFb = new Map<string, number>();
    for (const p of attemptRows) {
      if (p.level !== 'success') continue;
      const key = String(p.group_id ?? '');
      const t = new Date(p.at).getTime();
      if (t > (lastPostByFb.get(key) ?? 0)) lastPostByFb.set(key, t);
    }
    const logRows = await q<{
      group_id: string; post_link: string | null; post_status: string | null; comment_count: number | null;
      reactions: number | null; shares: number | null; last_collected_at: string | null;
    }>(
      `SELECT DISTINCT ON (group_id) group_id, post_link, post_status, comment_count, reactions, shares, last_collected_at
         FROM ${AP}.post_logs WHERE job_id = $1 AND group_id IS NOT NULL
        ORDER BY group_id, created_at DESC`,
      [jobId],
    ).catch(() => []);
    const logByFb = new Map(logRows.map((l) => [String(l.group_id), l]));
    // กลุ่มที่สั่งไว้: จากทุก assignment ของใบนี้ (รวมโพสต์ซ้ำ) หรือจาก Jarvis ถ้ายังไม่สั่ง
    const assignedRows = await q<{ gid: string }>(
      `SELECT DISTINCT jsonb_array_elements_text(COALESCE(group_ids::jsonb, '[]'::jsonb)) AS gid
         FROM ${AP}.assignments WHERE id = $1 OR id LIKE $1 || '-r%'`,
      [jobId],
    ).catch(() => []);
    const fbByRowId = new Map(groupRows.map((g) => [g.id, String(g.fb_group_id)]));
    const plannedFb = new Set<string>();
    for (const id of assignedRows.length ? assignedRows.map((r) => r.gid) : groupIds) {
      plannedFb.add(fbByRowId.get(id) ?? id);
    }
    for (const p of attemptRows) if (p.group_id) plannedFb.add(String(p.group_id));
    const groupResults: JarvisGroupResult[] = [...plannedFb].map((fb) => {
      const latest = attemptRows.find((p) => String(p.group_id) === fb) ?? null;
      const log = logByFb.get(fb) ?? null;
      return {
        fb_group_id: fb,
        name: fbName(fb),
        status: !latest ? 'waiting' : latest.level === 'success' ? postedOutcome(log?.post_status, log?.post_link) : 'failed',
        at: latest?.at ?? null,
        worker: machine(latest?.worker_id ?? null),
        error: latest && latest.level !== 'success' ? latest.message : null,
        post_link: log?.post_link || null,
        approval: log?.post_status || null,
        ...liveCounts(log),
        collected_at: log?.last_collected_at ?? null,
      };
    });
    // โพสต์ซ้ำเลือกได้เฉพาะกลุ่มที่ใบนี้เคยสั่ง/เคยลง — เดิมส่งทั้งคลังทุกใบ: 79 ใบ × 2,437 กลุ่ม ≈ 31 MB ต่อการเปิดหน้า
    // ทำให้หน้าศูนย์งาน/งานโพสต์ช้ามากหลังนำเข้ากลุ่มราชการ (4 พ.ย. 2569) · ลงกลุ่มใหม่ให้สั่งเป็นใบใหม่จาก Jarvis
    const repostGroups: JarvisRepostGroup[] = [...plannedFb].flatMap((fb) => {
      const g = groupByFb.get(fb);
      if (!g) return [];
      const last = lastPostByFb.get(fb);
      const until = last ? last + REPOST_MIN_GAP_DAYS * 86_400_000 : 0;
      return [{
        id: g.id,
        fb_group_id: fb,
        name: g.name,
        account_label: accountLabelByGroup.get(g.id) ?? null,
        blocked_until: until > Date.now() ? new Date(until).toISOString() : null,
      }];
    });
    // สั่งใบใหม่ด้วยเลขใบขอเดิม: กลุ่มที่งานนี้เพิ่งโพสต์ไม่ถึง 2 วัน — ไม่ปฏิเสธทั้งใบ ตอนสั่งจะข้ามกลุ่มพวกนี้แล้วบอกคนสั่ง
    const recentGroups: JarvisRecentGroup[] = row.status === 'pending'
      ? groupIds.flatMap((id) => {
        const fb = fbByRowId.get(id) ?? id;
        const last = lastPostByFb.get(fb);
        if (!last || last + REPOST_MIN_GAP_DAYS * 86_400_000 <= Date.now()) return [];
        return [{
          id,
          fb_group_id: fb,
          name: groupNames.get(id) ?? id,
          last_posted_at: new Date(last).toISOString(),
          available_at: new Date(last + REPOST_MIN_GAP_DAYS * 86_400_000).toISOString(),
        }];
      })
      : [];
    const posted = await q<{ post_link: string | null }>(
      `SELECT post_link FROM ${AP}.post_logs
        WHERE job_id = $1 AND COALESCE(post_link, '') <> '' ORDER BY created_at DESC LIMIT 1`,
      [jobId],
    ).catch(() => []);
    const jarvisStatus = row.status;
    return {
      request_no: row.request_no,
      created_at: row.created_at,
      requested_by_name: row.requested_by_name,
      jarvis_status: jarvisStatus,
      position: String(s.position ?? '').trim() || row.request_no,
      caption,
      apply_link: applyLink,
      group_links: groupLinks,
      post_mode: postMode,
      image_url: imageUrl,
      post_text: postText,
      post_bg: postBgFor(postMode, s.post_bg, imageUrl),
      caption_to_comment: captionToCommentFor(postMode),
      group_names: groupIds.map((id) => groupNames.get(id) ?? id),
      issues,
      account_id: account?.id ?? null,
      account_label: account?.label ?? null,
      target_worker: targetWorker,
      worker_online: targetWorker ? targetOnline : Boolean(account?.worker_online),
      worker_problem: workerProblem(
        targetWorker ?? account?.preferred_worker ?? null,
        targetWorker ? targetOnline : Boolean(account?.worker_online),
        targetWorker ? targetSeen?.last_seen ?? null : account?.worker_last_seen ?? null,
      ),
      requested_account_id: requestedAccountId,
      account_switched_from: switchedFrom,
      job_id: queue[0] ? jobId : null,
      queue_status: queue[0]?.status ?? null,
      queue_at: queue[0]?.created_at ?? null,
      queue_message: queue[0]?.message ?? null,
      post_link: posted[0]?.post_link ?? null,
      posts,
      repost_groups: repostGroups,
      recent_groups: recentGroups,
      group_results: groupResults,
    };
  };
  const out: JarvisPostOrder[] = new Array(rows.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(5, rows.length) }, async () => {
    while (next < rows.length) {
      const i = next++;
      out[i] = await buildOrder(rows[i]);
    }
  }));
  return out;
}

/**
 * โพสต์คำสั่งจาก Jarvis ที่โพสต์ไปแล้วซ้ำอีกรอบ ลงกลุ่มที่เลือกเอง: ใช้ job เดิม (อัปเดต caption
 * เป็นฉบับล่าสุดจาก Jarvis) + assignment ใหม่ jv-…-rN แล้วเข้าคิวโพสต์ สถานะใน Jarvis คงเป็น posted.
 */
export async function repostJarvisOrder(requestNo: string, groupIds: string[], requestedBy: string | null): Promise<string> {
  const order = (await listJarvisPostOrders({ requestNos: [requestNo] })).find((o) => o.request_no === requestNo);
  if (!order) throw new Error(`ไม่พบคำสั่งโพสต์ ${requestNo}`);
  if (order.jarvis_status === 'pending') throw new Error('ใบนี้ยังไม่เคยโพสต์ ใช้ปุ่มโพสต์ปกติก่อน');
  if (order.queue_status === 'queued' || order.queue_status === 'running') throw new Error('ใบนี้มีรอบโพสต์รอคิวหรือกำลังโพสต์อยู่');
  const captionIssues = isImageOnly(order.post_mode) ? [] : postCaptionIssues(order.caption);
  const modeIssue = postModeIssue(order.post_mode, order.image_url);
  if (modeIssue) captionIssues.push(modeIssue);
  if (order.post_mode === 'short_comment' && !order.post_text) captionIssues.push('ใบสั่งแบบ "ข้อความสั้น + คอมเมนต์" ยังไม่มีข้อความสั้นจาก Jarvis');
  if (captionIssues.length) throw new Error(`ยังโพสต์ไม่ได้: ${captionIssues.join(', ')}`);

  const wanted = [...new Set(groupIds.map(String).filter(Boolean))];
  if (!wanted.length) throw new Error('เลือกกลุ่มอย่างน้อย 1 กลุ่ม');
  const known = new Map(order.repost_groups.map((g) => [g.id, g]));
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length) throw new Error('มีกลุ่มที่ไม่อยู่ในระบบ ลองโหลดหน้าใหม่');
  const blocked = wanted.map((id) => known.get(id)!).filter((g) => g.blocked_until);
  if (blocked.length) {
    throw new Error(`งานนี้เพิ่งโพสต์ลง ${blocked.map((g) => g.name).join(', ')} ต้องเว้น ${REPOST_MIN_GAP_DAYS} วันก่อนโพสต์ซ้ำกลุ่มเดิม`);
  }

  // ใช้บัญชีกับเครื่องที่เลือกไว้ใน Jarvis (กลุ่มไม่ผูกกับบัญชีแล้ว) — ใบเก่าที่ไม่ได้เลือกบัญชี ค่อยหาบัญชีที่ผูกกลุ่ม
  let account: { id: string; label: string } | null;
  let workerOnline: boolean;
  if (order.account_id) {
    account = { id: order.account_id, label: order.account_label ?? order.account_id };
    workerOnline = order.worker_online;
  } else if (order.requested_account_id) {
    // Jarvis เลือกบัญชีไว้ แต่บัญชีนั้นไม่มีแล้ว (ถูกลบ) — ห้ามเปลี่ยนไปใช้บัญชีอื่นเอง
    throw new Error('บัญชีที่เลือกไว้ใน Jarvis ไม่มีในระบบแล้ว ให้ Jarvis สั่งใบนี้ใหม่โดยเลือกบัญชีที่มีอยู่');
  } else {
    const picked = await pickPostAccount(wanted);
    if (!picked) throw new Error('ไม่มีบัญชี Facebook ที่ผูกกับกลุ่มที่เลือก');
    const accountGroups = new Set((picked.group_ids ?? []).map(String));
    const otherAccount = wanted.filter((id) => !accountGroups.has(id));
    if (otherAccount.length) {
      throw new Error(`กลุ่ม ${otherAccount.map((id) => known.get(id)!.name).join(', ')} ใช้คนละบัญชีกับ ${picked.label} — สั่งแยกทีละบัญชี`);
    }
    account = picked;
    workerOnline = picked.worker_online;
  }
  if (!workerOnline) throw new Error(order.worker_problem ?? 'เครื่องยังไม่พร้อมรับงาน');

  const jobId = jarvisPostJobId(requestNo);
  const queueId = autopostId();
  await q(`ALTER TABLE ${AP}.jobs ADD COLUMN IF NOT EXISTS group_links JSONB`);
  await ensureJobsPostTextColumn();
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    // บัญชีที่มีงานอยู่แล้ว ไม่ปฏิเสธ — งานใหม่ต่อคิว worker รับทีละงานต่อบัญชีเอง (ล็อกต่อบัญชีใน claim)
    // รอบโพสต์ซ้ำใช้ลิงก์แยกกลุ่มชุดล่าสุดจาก Jarvis ด้วย (worker แทนลิงก์ตอนโพสต์ — autopost/server/group-apply-link.js)
    await client.query(
      `INSERT INTO ${AP}.jobs (id, title, owner, company, caption, apply_link, group_links, status, image_ref, post_text, caption_to_comment, post_bg)
       VALUES ($1, $2, 'SO Recruitment', 'SO Recruitment', $3, $4, $5::jsonb, 'pending', $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET caption = EXCLUDED.caption, apply_link = EXCLUDED.apply_link, group_links = EXCLUDED.group_links,
         image_ref = EXCLUDED.image_ref, post_text = EXCLUDED.post_text, caption_to_comment = EXCLUDED.caption_to_comment,
         post_bg = EXCLUDED.post_bg`,
      [jobId, `${order.position} · ${requestNo}`, order.caption, order.apply_link, order.group_links.length ? JSON.stringify(order.group_links) : null, imageRefFor(order.post_mode, order.image_url), order.post_text, order.caption_to_comment, order.post_bg],
    );
    const prior = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${AP}.assignments WHERE id = $1 OR id LIKE $1 || '-r%'`,
      [jobId],
    );
    const assignmentId = `${jobId}-r${(prior.rows[0]?.n ?? 0) + 1}`;
    await client.query(
      `INSERT INTO ${AP}.assignments (id, job_ids, group_ids, user_id) VALUES ($1, $2::jsonb, $3::jsonb, $4)`,
      [assignmentId, JSON.stringify([jobId]), JSON.stringify(wanted), account.id],
    );
    await client.query(
      `INSERT INTO ${AP}.post_run_queue (id, assignment_ids, user_id, status, requested_by, message, target_worker)
       VALUES ($1, $2::jsonb, $3, 'queued', $4, $5, $6)`,
      [queueId, JSON.stringify([assignmentId]), account.id, requestedBy || 'web', `Jarvis ${requestNo} (โพสต์ซ้ำ)`, order.target_worker],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return queueId;
}

/**
 * โพสต์คำสั่งจาก Jarvis 1 ใบ: สร้าง job + assignment ใน Auto-Post (id คงที่จากเลขใบขอ
 * กันกดซ้ำ) แล้วส่งเข้าคิวโพสต์ของบัญชีที่ผูกกลุ่มนั้น จากนั้นตั้งสถานะ Jarvis เป็น in_progress.
 */
export type JarvisPostStarted = {
  queueId: string;
  /** กลุ่มที่ข้ามเพราะใบนี้เพิ่งลงไม่ถึง 2 วัน (ไม่ได้อยู่ในรอบนี้) */
  skipped: JarvisRecentGroup[];
  /** จำนวนกลุ่มที่เข้าคิวจริง */
  groupCount: number;
};

/** "ข้าม 3 กลุ่มที่เพิ่งลง โพสต์ได้อีก 4 พ.ย. 09:21" — ว่างเมื่อไม่ได้ข้าม */
export function skippedGroupsNote(skipped: JarvisRecentGroup[]): string {
  if (!skipped.length) return '';
  const latest = skipped.map((g) => new Date(g.available_at).getTime()).reduce((a, b) => Math.max(a, b), 0);
  const when = new Date(latest).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `ข้าม ${skipped.length} กลุ่มที่เพิ่งลง (${skipped.map((g) => g.name).join(', ')}) โพสต์ได้อีก ${when}`;
}

export async function postJarvisOrder(requestNo: string, requestedBy: string | null): Promise<JarvisPostStarted> {
  const order = (await listJarvisPostOrders({ requestNos: [requestNo] })).find((o) => o.request_no === requestNo);
  if (!order) throw new Error(`ไม่พบคำสั่งโพสต์ ${requestNo}`);
  if (order.jarvis_status !== 'pending') throw new Error('ใบนี้สั่งโพสต์ไปแล้ว');
  if (order.issues.length) throw new Error(`ยังโพสต์ไม่ได้: ${order.issues.join(', ')}`);
  if (!order.account_id) throw new Error('ไม่มีบัญชี Facebook ที่ผูกกับกลุ่มนี้');
  if (!order.worker_online) throw new Error(order.worker_problem ?? 'เครื่องยังไม่พร้อมรับงาน');

  const jobId = jarvisPostJobId(requestNo);
  const queueId = autopostId();
  let skipped: JarvisRecentGroup[] = [];
  let groupCount = 0;
  await q(`ALTER TABLE ${AP}.post_run_queue ADD COLUMN IF NOT EXISTS target_worker VARCHAR(255)`);
  await q(`ALTER TABLE ${AP}.jobs ADD COLUMN IF NOT EXISTS group_links JSONB`);
  await ensureJobsPostTextColumn();
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    // บัญชีที่มีงานอยู่แล้ว ไม่ปฏิเสธ — งานใหม่ต่อคิว worker รับทีละงานต่อบัญชีเอง (ล็อกต่อบัญชีใน claim)
    const snapshot = await client.query<{ group_ids: string[]; apply_link: string | null; group_links: unknown }>(
      `SELECT COALESCE(to_jsonb(r)->'job_snapshot'->'group_ids', '[]'::jsonb) AS group_ids,
              NULLIF(TRIM(to_jsonb(r)->'job_snapshot'->>'apply_link'), '') AS apply_link,
              to_jsonb(r)->'job_snapshot'->'group_links' AS group_links
         FROM "jarvis_rm".job_posting_requests r
        WHERE r.request_no=$1 AND r.status='pending'
          AND COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content')='content'
        FOR UPDATE`,
      [requestNo],
    );
    if (!snapshot.rows[0]) throw new Error('ใบนี้สั่งโพสต์ไปแล้ว');
    // กลุ่มไม่ได้ผูกกับบัญชี: Jarvis เลือกกลุ่มไหนก็ได้ที่มีในระบบ บัญชีที่ยังไม่ได้เป็นสมาชิก worker จะกดเข้าร่วมให้
    const wanted = snapshot.rows[0].group_ids.map(String);
    const known = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM ${AP}.groups WHERE id::text = ANY($1::text[])`,
      [wanted],
    );
    const allowed = new Set(known.rows.map((r) => r.id));
    const inSystem = wanted.filter((id) => allowed.has(id));
    if (!inSystem.length) throw new Error('กลุ่มที่เลือกใน Jarvis ไม่มีในระบบ So Scraping');
    // กลุ่มที่ใบนี้เพิ่งลงไม่ถึง 2 วัน: ข้าม โพสต์ที่เหลือ — ถ้าเพิ่งลงครบทุกกลุ่ม ถึงจะปฏิเสธ
    const recentById = new Map(order.recent_groups.map((g) => [g.id, g]));
    skipped = inSystem.flatMap((id) => (recentById.has(id) ? [recentById.get(id)!] : []));
    const groups = inSystem.filter((id) => !recentById.has(id));
    if (!groups.length) {
      throw new Error(`ทุกกลุ่มที่เลือกเพิ่งลงใบนี้ไม่ถึง ${REPOST_MIN_GAP_DAYS} วัน · ${skippedGroupsNote(skipped)}`);
    }
    groupCount = groups.length;
    // ใบขอเดิมสั่งใหม่ใน Jarvis (เช่น หลังถูกตีกลับ): ใช้ job เดิม อัปเดตข้อความ แล้วเปิดรอบใหม่ jv-…-rN
    // ลิงก์สมัครแยกกลุ่ม (apply_link เดิม + group_links) เก็บไว้ที่งาน worker แทนลิงก์ตอนโพสต์ลงแต่ละกลุ่ม
    const groupLinks = parseGroupLinks(snapshot.rows[0].group_links);
    await client.query(
      `INSERT INTO ${AP}.jobs (id, title, owner, company, caption, apply_link, group_links, status, image_ref, post_text, caption_to_comment, post_bg)
       VALUES ($1, $2, 'SO Recruitment', 'SO Recruitment', $3, $4, $5::jsonb, 'pending', $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET caption = EXCLUDED.caption, title = EXCLUDED.title,
         apply_link = EXCLUDED.apply_link, group_links = EXCLUDED.group_links, image_ref = EXCLUDED.image_ref, post_text = EXCLUDED.post_text,
         caption_to_comment = EXCLUDED.caption_to_comment, post_bg = EXCLUDED.post_bg`,
      [jobId, `${order.position} · ${requestNo}`, order.caption, noApplyLink(order.post_mode) ? null : snapshot.rows[0].apply_link, groupLinks.length && !noApplyLink(order.post_mode) ? JSON.stringify(groupLinks) : null, imageRefFor(order.post_mode, order.image_url), order.post_text, order.caption_to_comment, order.post_bg],
    );
    const prior = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${AP}.assignments WHERE id = $1 OR id LIKE $1 || '-r%'`,
      [jobId],
    );
    const assignmentId = prior.rows[0]?.n ? `${jobId}-r${prior.rows[0].n + 1}` : jobId;
    await client.query(
      `INSERT INTO ${AP}.assignments (id, job_ids, group_ids, user_id) VALUES ($1, $2::jsonb, $3::jsonb, $4)`,
      [assignmentId, JSON.stringify([jobId]), JSON.stringify(groups), order.account_id],
    );
    // requested_by ≠ 'auto-daily' → worker ข้ามเพดานรายวันได้ เพราะคนสั่งเอง
    await client.query(
      `INSERT INTO ${AP}.post_run_queue (id, assignment_ids, user_id, status, requested_by, message, target_worker)
       VALUES ($1, $2::jsonb, $3, 'queued', $4, $5, $6)`,
      [queueId, JSON.stringify([assignmentId]), order.account_id, requestedBy || 'web',
        skipped.length ? `Jarvis ${requestNo} · ${skippedGroupsNote(skipped)}` : `Jarvis ${requestNo}`, order.target_worker],
    );
    await client.query(
      `UPDATE "jarvis_rm".job_posting_requests SET status='in_progress', updated_at=now() WHERE request_no=$1 AND status='pending'
         AND COALESCE(NULLIF(to_jsonb(job_posting_requests)->>'request_type', ''), 'content')='content'`,
      [requestNo],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return { queueId, skipped, groupCount };
}

/** งานโพสต์ที่ผูกบัญชี+กลุ่มไว้แล้วใน Auto-Post — ให้สั่งโพสต์จากหน้าเว็บได้โดยตรง */
export type PostAssignment = {
  id: string;
  job_titles: string;
  caption_preview: string;
  has_image: boolean;
  account_id: string | null;
  account_label: string | null;
  preferred_worker: string | null;
  worker_online: boolean;
  paused: boolean;
  group_count: number;
  last_queue_status: string | null;
  last_queue_at: string | null;
};

export async function listPostAssignments(): Promise<PostAssignment[]> {
  try {
    return await q<PostAssignment>(
      `SELECT a.id,
              COALESCE((SELECT string_agg(COALESCE(NULLIF(TRIM(j.title), ''), j.id), ', ')
                          FROM ${AP}.jobs j WHERE a.job_ids::jsonb ? j.id), '-') AS job_titles,
              COALESCE((SELECT left(j.caption, 160) FROM ${AP}.jobs j WHERE a.job_ids::jsonb ? j.id LIMIT 1), '') AS caption_preview,
              EXISTS (SELECT 1 FROM ${AP}.jobs j WHERE a.job_ids::jsonb ? j.id AND COALESCE(j.image_ref, '') <> '') AS has_image,
              u.id AS account_id,
              COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS account_label,
              u.preferred_worker,
              EXISTS (SELECT 1 FROM ${AP}.workers w
                       WHERE w.name=u.preferred_worker AND w.last_seen > now() - interval '2 minutes') AS worker_online,
              (u.paused_until IS NOT NULL AND u.paused_until > now()) AS paused,
              -- Worker (loadConfig.ts) uses the assignment's groups, or the account's when that list is empty.
              COALESCE(NULLIF(jsonb_array_length(CASE WHEN jsonb_typeof(a.group_ids::jsonb)='array' THEN a.group_ids::jsonb ELSE '[]'::jsonb END), 0),
                       jsonb_array_length(CASE WHEN jsonb_typeof(u.group_ids::jsonb)='array' THEN u.group_ids::jsonb ELSE '[]'::jsonb END),
                       0)::int AS group_count,
              lq.status AS last_queue_status,
              lq.created_at AS last_queue_at
         FROM ${AP}.assignments a
         LEFT JOIN ${AP}.users u ON u.id = a.user_id
         LEFT JOIN LATERAL (
           SELECT q.status, q.created_at FROM ${AP}.post_run_queue q
            WHERE q.assignment_ids::jsonb ? a.id AND COALESCE(q.mode, 'post') = 'post'
            ORDER BY q.created_at DESC LIMIT 1
         ) lq ON true
        ORDER BY a.id`,
    );
  } catch {
    return [];
  }
}

/**
 * สั่งโพสต์จริง 1 งาน (assignment) เข้าคิว Auto-Post. ตรวจให้ก่อนว่าบัญชีพร้อม
 * เครื่องที่ผูกออนไลน์ มีกลุ่ม และบัญชีนี้ยังไม่มีคิวค้าง — กันกดซ้ำแล้วโพสต์ซ้ำ.
 */
export async function enqueueAssignmentPost(assignmentId: string, requestedBy: string | null): Promise<string> {
  const rows = (await listPostAssignments()).filter((row) => row.id === assignmentId);
  const row = rows[0];
  if (!row) throw new Error('ไม่พบงานโพสต์นี้');
  if (!row.account_id) throw new Error('งานโพสต์นี้ยังไม่ได้ผูกบัญชี Facebook');
  if (row.group_count <= 0) throw new Error('งานโพสต์นี้ยังไม่ได้เลือกกลุ่ม');
  if (row.paused) throw new Error('บัญชี Facebook นี้ถูกพักชั่วคราว');
  if (!row.preferred_worker) throw new Error('บัญชี Facebook นี้ยังไม่ได้ผูกกับเครื่อง Worker');
  if (!row.worker_online) throw new Error(`เครื่อง ${row.preferred_worker} ยังออฟไลน์ เปิด Autopost บนเครื่องนั้นก่อน`);
  const busy = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${AP}.post_run_queue
      WHERE user_id=$1 AND status IN ('queued', 'running')`,
    [row.account_id],
  );
  if ((busy[0]?.n ?? 0) > 0) throw new Error('บัญชีนี้มีงานโพสต์รอคิวหรือกำลังโพสต์อยู่แล้ว');
  const id = autopostId();
  // requested_by ≠ 'auto-daily' → worker ข้ามเพดานรายวันได้ เพราะคนสั่งเอง
  await q(
    `INSERT INTO ${AP}.post_run_queue (id, assignment_ids, user_id, status, requested_by, message)
     VALUES ($1, $2::jsonb, $3, 'queued', $4, $5)`,
    [id, JSON.stringify([assignmentId]), row.account_id, requestedBy || 'web', `สั่งโพสต์จากหน้าเว็บ: ${row.job_titles}`],
  );
  return id;
}

// ---------------------------------------------------------------------------
// จัดการกลุ่มโพสต์ + ผูกกลุ่มเข้าบัญชี (native — แทน iframe เดิม)
// ---------------------------------------------------------------------------
export { GROUP_SECTORS, isGroupSector, groupSectorLabel } from './group-sectors';
export type { GroupSector } from './group-sectors';

export type PostingGroup = {
  id: string;
  name: string;
  fb_group_id: string;
  province: string | null;
  department: string | null;
  sector: GroupSector;
  /** ประเภทงานที่กลุ่มนี้รับ (ช่าง ธุรการ … Valet) — [] = ยังไม่ระบุ */
  job_types: GroupJobType[];
};

/** คอลัมน์ประเภทกลุ่ม (schema-031 แบบ runtime เหมือน department) — กลุ่มเดิมเป็นเอกชน */
async function ensureGroupSectorColumn(): Promise<void> {
  await q(`ALTER TABLE ${AP}.groups ADD COLUMN IF NOT EXISTS sector VARCHAR(16) NOT NULL DEFAULT 'private'`);
}

/** กลุ่ม Facebook ทั้งหมดในระบบ. guarded — [] ถ้า schema ไม่มี. */
export async function listPostingGroups(): Promise<PostingGroup[]> {
  try {
    await ensureGroupSectorColumn();
    const rows = await q<Omit<PostingGroup, 'job_types'> & { job_positions: unknown }>(
      `SELECT id, COALESCE(NULLIF(TRIM(name), ''), fb_group_id) AS name,
              fb_group_id, province, department,
              CASE WHEN sector = 'government' THEN 'government' ELSE 'private' END AS sector,
              COALESCE(job_positions, '[]'::jsonb) AS job_positions
         FROM ${AP}.groups
        ORDER BY created_at DESC`,
    );
    return rows.map(({ job_positions, ...g }) => ({ ...g, job_types: normalizeGroupJobTypes(job_positions) }));
  } catch {
    return [];
  }
}

/**
 * สมาชิกกลุ่มต่อบัญชี (เจ้าของ 19 พ.ย. 2569: "บัญชี ก เข้าร่วมแล้วกี่กลุ่ม กลุ่มไหนยังไม่เข้า")
 * ที่มา: ตาราง group_memberships (รอบเช็กกลุ่มอ่านหน้า "กลุ่มของคุณ" + รอบโพสต์จดผล)
 * ยังไม่มีแถว แต่เคยโพสต์ลงกลุ่มนั้นได้ = นับเป็นสมาชิก · ไม่มีทั้งสองอย่าง = ยังไม่ได้เช็ก
 */
export type GroupMembershipState = 'member' | 'visitor' | 'pending' | 'questions' | 'not_member' | 'unknown' | 'unchecked';

export type AccountGroupCoverage = {
  user_id: string;
  label: string;
  status: 'ok' | 'paused' | 'retired' | 'verify';
  total: number;
  member: number;
  /** ยังไม่ได้เข้า แต่กลุ่มให้โพสต์ได้ (กลุ่มสาธารณะ) — รวมกลุ่มที่รายชื่อบอกว่ายังไม่เข้าแต่บัญชีเคยโพสต์ลงได้ */
  visitor: number;
  pending: number;
  questions: number;
  not_member: number;
  unknown: number;
  unchecked: number;
  /** อ่านหน้า "กลุ่มของคุณ" ครั้งล่าสุด — null = ยังไม่เคย ตัวเลขยังมาจากการโพสต์อย่างเดียว */
  list_checked_at: string | null;
};

async function membershipCellsSql(): Promise<string> {
  const rows = await q<{ t: string | null }>(`SELECT to_regclass('${AP_SCHEMA}.group_memberships')::text AS t`);
  const gm = rows[0]?.t
    ? `SELECT user_id, fb_group_id, state, note, checked_at FROM ${AP}.group_memberships`
    : `SELECT NULL::text AS user_id, NULL::text AS fb_group_id, NULL::text AS state, NULL::text AS note, NULL::timestamptz AS checked_at WHERE false`;
  return `WITH gm AS (${gm}),
     posted AS (SELECT DISTINCT user_id, group_id FROM ${AP}.post_logs WHERE group_id IS NOT NULL),
     cells AS (
       SELECT u.id AS user_id, g.fb_group_id, COALESCE(NULLIF(TRIM(g.name), ''), g.fb_group_id) AS group_name,
              CASE WHEN gm.state = 'not_member' AND p.user_id IS NOT NULL THEN 'visitor'
                   ELSE COALESCE(gm.state, CASE WHEN p.user_id IS NOT NULL THEN 'member' END, 'unchecked') END AS state,
              gm.note, gm.checked_at, (gm.state IS NULL AND p.user_id IS NOT NULL) AS from_posts
         FROM ${AP}.users u
        CROSS JOIN ${AP}.groups g
         LEFT JOIN gm ON gm.user_id = u.id AND gm.fb_group_id = g.fb_group_id
         LEFT JOIN posted p ON p.user_id = u.id AND p.group_id = g.fb_group_id
        WHERE g.fb_group_id IS NOT NULL)`;
}

export async function listAccountGroupCoverage(): Promise<AccountGroupCoverage[]> {
  try {
    const cells = await membershipCellsSql();
    const rows = await q<AccountGroupCoverage>(
      `${cells}
       SELECT u.id AS user_id, COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label,
              CASE WHEN COALESCE(u.pause_reason, '') LIKE 'เลิกใช้โพสต์%' THEN 'retired'
                   WHEN u.paused_until > now() THEN 'paused'
                   WHEN u.needs_verification_since IS NOT NULL THEN 'verify'
                   ELSE 'ok' END AS status,
              count(c.*)::int AS total,
              count(*) FILTER (WHERE c.state = 'member')::int AS member,
              count(*) FILTER (WHERE c.state = 'visitor')::int AS visitor,
              count(*) FILTER (WHERE c.state = 'pending')::int AS pending,
              count(*) FILTER (WHERE c.state = 'questions')::int AS questions,
              count(*) FILTER (WHERE c.state = 'not_member')::int AS not_member,
              count(*) FILTER (WHERE c.state = 'unknown')::int AS unknown,
              count(*) FILTER (WHERE c.state = 'unchecked')::int AS unchecked,
              (SELECT max(r.created_at) FROM ${AP}.run_logs r
                WHERE r.user_id = u.id AND r.meta->>'kind' = 'group_check' AND (r.meta->>'read')::int > 0) AS list_checked_at
         FROM ${AP}.users u
         LEFT JOIN cells c ON c.user_id = u.id
        GROUP BY u.id
        ORDER BY (CASE WHEN COALESCE(u.pause_reason, '') LIKE 'เลิกใช้โพสต์%' THEN 2
                       WHEN u.paused_until > now() OR u.needs_verification_since IS NOT NULL THEN 1 ELSE 0 END),
                 member DESC, label`,
    );
    return rows;
  } catch (e) {
    console.warn(`[groups] นับกลุ่มต่อบัญชีไม่ได้: ${(e as Error).message}`);
    return [];
  }
}

export type AccountGroupRow = {
  fb_group_id: string;
  group_name: string;
  state: GroupMembershipState;
  note: string | null;
  checked_at: string | null;
  from_posts: boolean;
};

/** ทุกกลุ่มในระบบ กับสถานะของบัญชีนี้ — ยังไม่เข้าอยู่บน เข้าแล้วอยู่ล่าง */
export async function listAccountGroups(userId: string): Promise<AccountGroupRow[]> {
  try {
    const cells = await membershipCellsSql();
    return await q<AccountGroupRow>(
      `${cells}
       SELECT fb_group_id, group_name, state, note, checked_at, from_posts FROM cells
        WHERE user_id = $1
        ORDER BY array_position(ARRAY['not_member','unknown','questions','pending','visitor','unchecked','member'], state), group_name`,
      [userId],
    );
  } catch (e) {
    console.warn(`[groups] อ่านกลุ่มของบัญชี ${userId} ไม่ได้: ${(e as Error).message}`);
    return [];
  }
}

/** จำนวนบัญชีที่เป็นสมาชิกต่อกลุ่ม (คลังกลุ่มโชว์ "สมาชิก N บัญชี") */
export async function groupMemberCounts(): Promise<Map<string, number>> {
  try {
    const cells = await membershipCellsSql();
    const rows = await q<{ fb_group_id: string; n: number }>(
      `${cells}
       SELECT fb_group_id, count(*) FILTER (WHERE state = 'member')::int AS n FROM cells GROUP BY fb_group_id`,
    );
    return new Map(rows.map((r) => [r.fb_group_id, r.n]));
  } catch {
    return new Map();
  }
}

/** กลุ่มที่มีเลข Facebook นี้อยู่แล้ว — เลขกลุ่มซ้ำไม่ได้ (unique) */
export async function findPostingGroupByFbId(
  fbGroupId: string,
): Promise<{ id: string; name: string; sector: GroupSector; department: string | null } | null> {
  await ensureGroupSectorColumn();
  const rows = await q<{ id: string; name: string; sector: GroupSector; department: string | null }>(
    `SELECT id, COALESCE(NULLIF(TRIM(name), ''), fb_group_id) AS name,
            CASE WHEN sector = 'government' THEN 'government' ELSE 'private' END AS sector, department
       FROM ${AP}.groups WHERE fb_group_id = $1 LIMIT 1`,
    [fbGroupId.trim()],
  );
  return rows[0] ?? null;
}

/** เพิ่มกลุ่มใหม่. คืน id กลุ่ม. */
export async function createPostingGroup(input: {
  fbGroupId: string;
  name?: string | null;
  province?: string | null;
  department?: string | null;
  sector?: GroupSector | null;
  jobTypes?: GroupJobType[];
}): Promise<string> {
  const id = autopostId();
  const name = (input.name || '').trim() || `Group ${input.fbGroupId}`;
  await ensureGroupSectorColumn();
  await q(
    `INSERT INTO ${AP}.groups (id, name, fb_group_id, province, department, sector, job_positions)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [id, name, input.fbGroupId.trim(), input.province || null, input.department || null, input.sector || 'private', JSON.stringify(input.jobTypes ?? [])],
  );
  return id;
}

/** กลุ่มที่มีอยู่แล้วจากเลขกลุ่มหลายตัว (เพิ่มทีละหลายกลุ่ม) */
export async function findPostingGroupsByFbIds(
  fbGroupIds: string[],
): Promise<{ fb_group_id: string; name: string; sector: GroupSector }[]> {
  if (!fbGroupIds.length) return [];
  await ensureGroupSectorColumn();
  return q<{ fb_group_id: string; name: string; sector: GroupSector }>(
    `SELECT fb_group_id, COALESCE(NULLIF(TRIM(name), ''), fb_group_id) AS name,
            CASE WHEN sector = 'government' THEN 'government' ELSE 'private' END AS sector
       FROM ${AP}.groups WHERE fb_group_id = ANY($1::text[])`,
    [fbGroupIds],
  );
}

/**
 * เพิ่มหลายกลุ่มในคำสั่งเดียว ค่าธุรกิจ/หมวด/จังหวัด/ประเภทงานเดียวกันทั้งรอบ
 * เลขที่มีอยู่แล้ว (รวมที่มีคนเพิ่มพร้อมกัน) ข้ามโดย unique fb_group_id · คืนเลขที่เพิ่มได้จริง
 */
export async function createPostingGroups(input: {
  fbGroupIds: string[];
  province?: string | null;
  department?: string | null;
  sector?: GroupSector | null;
  jobTypes?: GroupJobType[];
}): Promise<string[]> {
  if (!input.fbGroupIds.length) return [];
  await ensureGroupSectorColumn();
  const ids = input.fbGroupIds.map(() => autopostId());
  const rows = await q<{ fb_group_id: string }>(
    `INSERT INTO ${AP}.groups (id, name, fb_group_id, province, department, sector, job_positions)
     SELECT x.id, 'Group ' || x.fb, x.fb, $3, $4, $5, $6::jsonb
       FROM unnest($1::text[], $2::text[]) AS x(id, fb)
     ON CONFLICT (fb_group_id) DO NOTHING
     RETURNING fb_group_id`,
    [ids, input.fbGroupIds, input.province || null, input.department || null, input.sector || 'private', JSON.stringify(input.jobTypes ?? [])],
  );
  return rows.map((r) => r.fb_group_id);
}

/** ตั้งประเภทงานของกลุ่ม (ทับทั้งชุด) */
export async function setPostingGroupJobTypes(id: string, jobTypes: GroupJobType[]): Promise<void> {
  await q(`UPDATE ${AP}.groups SET job_positions = $2::jsonb WHERE id = $1`, [id, JSON.stringify(jobTypes)]);
}

/** ตั้งจังหวัดของกลุ่ม — หลายจังหวัดคั่นด้วยจุลภาค · "ทั่วประเทศ" = ทุกจังหวัด · ว่าง = ไม่ระบุ */
export async function setPostingGroupProvince(id: string, province: string | null): Promise<void> {
  await q(`UPDATE ${AP}.groups SET province = $2 WHERE id = $1`, [id, province]);
}

/** เปลี่ยนประเภทกลุ่ม ราชการ/เอกชน */
export async function setPostingGroupSector(id: string, sector: GroupSector): Promise<void> {
  await ensureGroupSectorColumn();
  await q(`UPDATE ${AP}.groups SET sector = $2 WHERE id = $1`, [id, sector]);
}

/** ติดป้ายว่ากลุ่มนี้เป็นของธุรกิจไหน (LBD/LBA/LM…) — null = ไม่ระบุ */
export async function setPostingGroupDepartment(id: string, department: string | null): Promise<void> {
  await q(`UPDATE ${AP}.groups SET department = $2 WHERE id = $1`, [id, department]);
}

/** ลบกลุ่ม + ถอดกลุ่มนั้นออกจากทุกบัญชีที่ผูกไว้ (กัน group_ids ชี้กลุ่มที่หายไป). */
export async function deletePostingGroup(id: string): Promise<void> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM ${AP}.groups WHERE id = $1`, [id]);
    await client.query(
      `UPDATE ${AP}.users
          SET group_ids = COALESCE((
                SELECT jsonb_agg(v) FROM jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(group_ids::jsonb) = 'array' THEN group_ids::jsonb ELSE '[]'::jsonb END
                ) AS v WHERE v <> $1
              ), '[]'::jsonb)
        WHERE group_ids::jsonb ? $1`,
      [id],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** ตั้งกลุ่มของบัญชี (แทนที่ทั้งชุด). */
export async function setAccountGroups(userId: string, groupIds: string[]): Promise<void> {
  await q(
    `UPDATE ${AP}.users SET group_ids = $2::jsonb, updated_at = now() WHERE id = $1`,
    [userId, JSON.stringify(groupIds)],
  );
}

/**
 * อนุมัติร่างคอนเทนต์ → ส่งเข้าคิวโพสต์ของ autopost: สร้าง job (+image_ref ชี้รูป AI) +
 * assignment (บัญชีที่เลือก, กลุ่มว่าง = ใช้กลุ่มที่ตั้งในบัญชี) + post_run_queue (queued).
 * ทั้งหมดอยู่ schema `so_autopost_jobs` (DB เดียวกัน). แล้วบันทึก campaign_posts ฝั่ง orchestrator
 * (เตรียมวัดผลเฟส 4). worker บนเครื่อง PC จะหยิบคิวไปโพสต์ FB พร้อมรูป.
 */
export type PostMode = 'both' | 'image' | 'caption';

export async function enqueueApprovedPost(opts: {
  campaign: CampaignRow;
  content: { id: string; caption: string | null; has_image: boolean; image_generation_ok: boolean };
  userId: string;
  requestedBy: string | null;
  /** โพสต์อะไร: ทั้งคู่ / เฉพาะรูป / เฉพาะแคปชัน (default both) */
  postMode?: PostMode;
  feedbackCode?: string;
  feedbackNote?: string | null;
}) {
  const { campaign, content, userId, requestedBy } = opts;
  const mode: PostMode = opts.postMode ?? 'both';
  const jobId = autopostId();
  const assignmentId = autopostId();
  const queueId = autopostId();
  const title = (campaign.title || campaign.request_no || 'ประกาศรับสมัครงาน').slice(0, 500);
  // เลือกโพสต์: เฉพาะแคปชัน = ไม่แนบรูป · เฉพาะรูป = แคปชันว่าง (ต้องมีรูปจริง)
  const useImage = mode !== 'caption' && content.has_image;
  const useCaption = mode !== 'image';
  const imageRef = useImage ? `campaign-content:${content.id}` : null;
  const captionText = useCaption ? (content.caption || '') : '';

  // เผื่อ schema autopost ยังไม่มีคอลัมน์ image_ref (idempotent)
  await q(`ALTER TABLE ${AP}.jobs ADD COLUMN IF NOT EXISTS image_ref TEXT`);

  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    // ล็อก campaign ก่อนสร้างคิว กันกดอนุมัติซ้ำหรือชนกับ “ให้ AI คิดใหม่”.
    const locked = await client.query<{ campaign_status: string; content_status: string; campaign: CampaignRow; caption: string | null; quality_checks: ContentQualityResult | null; gen_notes: Record<string, any> | null; has_image: boolean; image_generation_ok: boolean; poster_fields: PosterFields | null }>(
      `SELECT c.status AS campaign_status, cc.status AS content_status,
              to_jsonb(c.*) AS campaign, cc.caption, cc.quality_checks, cc.gen_notes,
              cc.poster_fields, (cc.image_bytes IS NOT NULL) AS has_image,
              COALESCE((cc.gen_notes->'image_generation'->>'ok')::boolean, false) AS image_generation_ok
         FROM recruit_campaigns c
         JOIN campaign_contents cc ON cc.id = $2 AND cc.campaign_id = c.id
        WHERE c.id = $1
        FOR UPDATE OF c, cc`,
      [campaign.id, content.id],
    );
    if (locked.rows[0]?.campaign_status !== 'approved' || locked.rows[0]?.content_status !== 'approved') {
      throw new Error('กรุณาอนุมัติ Content และตรวจหน้าสรุปก่อนเริ่ม Auto-post');
    }
    if (locked.rows[0].gen_notes?.generation_mode === 'preview') {
      throw new Error('ร่างนี้เป็น Preview ชั่วคราว ใช้ตรวจรูปและแคปชันเท่านั้น กรุณาให้ Worker สร้างร่าง Production ก่อนโพสต์');
    }
    // ตรวจซ้ำภายใน transaction หลังล็อกแถว เพื่อกันทั้งการกดซ้ำและการแก้ caption แข่งกับการอนุมัติ.
    const quality = evaluateContentQuality({
      campaign: locked.rows[0].campaign,
      caption: locked.rows[0].caption,
      posterFields: locked.rows[0].poster_fields ?? locked.rows[0].quality_checks?.posterFields ?? null,
      imageReady: locked.rows[0].has_image && locked.rows[0].image_generation_ok,
      researchGate: locked.rows[0].gen_notes?.research_gate ?? null,
    });
    await client.query(
      `UPDATE campaign_contents
          SET quality_status=$2, quality_score=$3, quality_checks=$4::jsonb, quality_checked_at=now()
        WHERE id=$1`,
      [content.id, quality.status, quality.score, JSON.stringify(quality)],
    );
    if (quality.blocking) {
      throw new Error(`ยังอนุมัติไม่ได้ กรุณาแก้ข้อมูลเหล่านี้ก่อน: ${qualityFailureMessages(quality).join(' · ')}`);
    }
    const accountReady = await client.query<{ id: string; group_count: number; group_ids: unknown; paused_until: string | null; preferred_worker: string | null; worker_online: boolean; preflight_ready: boolean; preflight_verified: boolean }>(
      `SELECT u.id,
              jsonb_array_length(CASE WHEN jsonb_typeof(u.group_ids::jsonb)='array' THEN u.group_ids::jsonb ELSE '[]'::jsonb END)::int AS group_count,
              CASE WHEN jsonb_typeof(u.group_ids::jsonb)='array' THEN u.group_ids::jsonb ELSE '[]'::jsonb END AS group_ids,
              u.paused_until, u.preferred_worker,
              CASE WHEN NULLIF(TRIM(u.preferred_worker),'') IS NULL THEN true
                   ELSE EXISTS (SELECT 1 FROM ${AP}.workers w WHERE w.name=u.preferred_worker AND w.last_seen > now() - interval '2 minutes')
              END AS worker_online,
              EXISTS (
                SELECT 1 FROM ${AP}.workers w
                 WHERE w.name=u.preferred_worker
                   AND w.last_seen > now() - interval '2 minutes'
                   AND COALESCE(w.meta->'capabilities', '[]'::jsonb) ? 'preflight'
                   AND ($2 = '' OR COALESCE(w.meta->>'build_sha', '') = $2)
              ) AS preflight_ready,
              EXISTS (
                SELECT 1 FROM ${AP}.post_run_queue q
                 WHERE q.user_id=u.id AND q.mode='preflight' AND q.status='completed'
                   AND q.finished_at > now() - interval '24 hours'
                   AND ($2 = '' OR COALESCE(q.worker_build_sha, '') = $2)
              ) AS preflight_verified
         FROM ${AP}.users u WHERE u.id=$1`,
      [userId, REQUIRED_WORKER_BUILD_SHA],
    );
    const account = accountReady.rows[0];
    if (!account) throw new Error('ไม่พบบัญชี Facebook ที่เลือก');
    if (Number(account.group_count) <= 0) throw new Error('บัญชี Facebook นี้ยังไม่ได้เลือกกลุ่มที่จะเผยแพร่');
    if (account.paused_until && new Date(account.paused_until) > new Date()) throw new Error('บัญชี Facebook นี้ถูกพักชั่วคราว กรุณาแก้ Session หรือข้อจำกัดบัญชีก่อน');
    if (!account.worker_online) throw new Error(`เครื่องที่ผูกกับบัญชี Facebook (${account.preferred_worker}) ยังออฟไลน์`);
    if (!account.preflight_ready) throw new Error(`เครื่องที่ผูกกับบัญชี Facebook (${account.preferred_worker}) ยังเป็นรุ่นเดิม กรุณารีเฟรช Worker ก่อน`);
    // snapshot กลุ่ม ณ วันที่กด Auto-post: ภายหลังแก้กลุ่มในบัญชีแล้ว งานนี้ยังนับ/โพสต์ตามชุดที่คนยืนยันไว้
    const selectedGroupIds = Array.isArray(account.group_ids) ? account.group_ids.map(String) : [];
    await client.query(
      `INSERT INTO ${AP}.jobs (id, title, owner, company, caption, status, image_ref)
       VALUES ($1, $2, 'SO Recruitment', 'SO Recruitment', $3, 'pending', $4)`,
      [jobId, title, captionText, imageRef],
    );
    await client.query(
      `INSERT INTO ${AP}.assignments (id, job_ids, group_ids, user_id)
       VALUES ($1, $2::jsonb, $3::jsonb, $4)`,
      [assignmentId, JSON.stringify([jobId]), JSON.stringify(selectedGroupIds), userId],
    );
    // ทุกงานนับเพดานต่อวันของบัญชี (ค่าที่ตั้งบนหน้าเว็บ) ไม่มีงานไหนข้ามเพดาน — autopost/server/post-pacing.js
    await client.query(
      `INSERT INTO ${AP}.post_run_queue (id, assignment_ids, user_id, status, requested_by, message)
       VALUES ($1, $2::jsonb, $3, 'queued', $4, $5)`,
      [queueId, JSON.stringify([assignmentId]), userId, requestedBy || 'orchestrator', `orchestrator campaign ${campaign.id}`],
    );
    await client.query(
      `INSERT INTO campaign_posts (campaign_id, content_id, platform, account_ref, job_ref)
       VALUES ($1, $2, 'facebook', $3, $4)`,
      [campaign.id, content.id, userId, jobId],
    );
    await client.query(`UPDATE campaign_contents SET status = 'approved', reject_reason = NULL WHERE id = $1`, [content.id]);
    const feedbackCode = FEEDBACK_CODES.has(String(opts.feedbackCode || '')) ? String(opts.feedbackCode) : 'ready';
    await client.query(
      `INSERT INTO content_feedback
         (campaign_id, content_id, decision, reason_codes, note, reviewer)
       VALUES ($1, $2, 'approved', ARRAY[$3]::text[], $4, $5)
       ON CONFLICT (content_id, decision) DO UPDATE SET
         reason_codes=EXCLUDED.reason_codes, note=EXCLUDED.note,
         reviewer=EXCLUDED.reviewer, created_at=now()`,
      [campaign.id, content.id, feedbackCode, opts.feedbackNote || null, requestedBy],
    );
    await client.query(
      `UPDATE recruit_campaigns SET status = 'posting', status_note = NULL, updated_at = now() WHERE id = $1`,
      [campaign.id],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  return { jobId, assignmentId, queueId };
}

export type CampaignPostQueueState = {
  campaign_id: string;
  queue_id: string;
  assignment_id: string;
  user_id: string;
  status: string;
  error: string | null;
  created_at: string;
  finished_at: string | null;
};

/** สถานะคิวโพสต์ล่าสุดของแต่ละ campaign เพื่อให้ Work Center แสดงผลจริงจาก Auto-Post. */
export async function listCampaignPostQueueStates(): Promise<CampaignPostQueueState[]> {
  try {
    return await q<CampaignPostQueueState>(
      `SELECT DISTINCT ON (cp.campaign_id)
              cp.campaign_id, q.id AS queue_id, a.id AS assignment_id, q.user_id,
              q.status, NULLIF(COALESCE(q.error, ''), '') AS error,
              q.created_at, q.finished_at
         FROM campaign_posts cp
         JOIN ${AP}.assignments a ON a.job_ids ? cp.job_ref
         JOIN ${AP}.post_run_queue q ON q.assignment_ids ? a.id
        ORDER BY cp.campaign_id, q.created_at DESC`,
    );
  } catch {
    return [];
  }
}

/** สถานะคิวโพสต์ล่าสุดของ campaign เดียว ใช้ล็อก action ที่ชนกับงานโพสต์. */
export async function getCampaignPostQueueState(campaignId: string): Promise<CampaignPostQueueState | null> {
  try {
    const rows = await q<CampaignPostQueueState>(
      `SELECT cp.campaign_id, q.id AS queue_id, a.id AS assignment_id, q.user_id,
              q.status, NULLIF(COALESCE(q.error, ''), '') AS error,
              q.created_at, q.finished_at
         FROM campaign_posts cp
         JOIN ${AP}.assignments a ON a.job_ids ? cp.job_ref
         JOIN ${AP}.post_run_queue q ON q.assignment_ids ? a.id
        WHERE cp.campaign_id = $1
        ORDER BY q.created_at DESC
        LIMIT 1`,
      [campaignId],
    );
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

export type CampaignAutopostProgress = {
  selected_groups: number;
  posted_groups: number;
  attempted_groups: number;
};

/** ความคืบหน้าจริงต่อกลุ่ม — ใช้ชุดกลุ่มที่ snapshot ไว้ตอนกด Auto-post. */
export async function getCampaignAutopostProgress(campaignId: string): Promise<CampaignAutopostProgress | null> {
  try {
    const rows = await q<CampaignAutopostProgress>(
      `SELECT
          COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(a.group_ids::jsonb)='array' THEN a.group_ids::jsonb ELSE '[]'::jsonb END), 0)::int AS selected_groups,
          count(DISTINCT NULLIF(TRIM(pl.group_id), '')) FILTER (WHERE NULLIF(TRIM(pl.post_link), '') IS NOT NULL)::int AS posted_groups,
          count(DISTINCT NULLIF(TRIM(pl.group_id), ''))::int AS attempted_groups
       FROM campaign_posts cp
       JOIN ${AP}.assignments a ON a.job_ids ? cp.job_ref
       LEFT JOIN ${AP}.post_logs pl ON pl.job_id = cp.job_ref
      WHERE cp.campaign_id = $1
      GROUP BY a.id, a.group_ids
      ORDER BY max(cp.created_at) DESC
      LIMIT 1`,
      [campaignId],
    );
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * เปลี่ยน campaign เข้าสู่ drafting แบบ atomic เฉพาะเมื่อไม่มี draft/post/measure ที่กำลังทำ.
 * ป้องกัน action ถูกเรียกตรงหรือกดซ้อน แม้หน้า UI จะเก่าอยู่.
 */
export async function beginCampaignDraftRetry(campaignId: string, ownerUser: string | null): Promise<boolean> {
  if (!isContentGenerationEnabled()) {
    await q(
      `UPDATE recruit_campaigns
          SET status='needs_input', status_note=$2, updated_at=now()
        WHERE id=$1`,
      [campaignId, CONTENT_DISABLED_OPERATOR_MESSAGE],
    );
    return false;
  }
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const campaigns = await client.query<{ status: string }>(
      `SELECT status FROM recruit_campaigns WHERE id = $1 FOR UPDATE`,
      [campaignId],
    );
    const status = campaigns.rows[0]?.status;
    if (!status || ['posting', 'measuring'].includes(status)) {
      await client.query('ROLLBACK');
      return false;
    }
    // สถานะ campaign อาจค้างเป็น researching/drafting จาก worker ที่ตายไปแล้ว.
    // ล็อกจริงต้องดูคิวที่ยัง queued/running; ถ้าไม่มีจึงเริ่ม retry ได้อย่างปลอดภัย.
    const activeDraft = await client.query<{ busy: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM work_queue
          WHERE ref_id=$1 AND type='draft' AND status IN ('queued','running')
       ) AS busy`,
      [campaignId],
    );
    if (activeDraft.rows[0]?.busy) {
      await client.query('ROLLBACK');
      return false;
    }
    const busy = await client.query<{ busy: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM campaign_posts cp
           JOIN ${AP}.assignments a ON a.job_ids ? cp.job_ref
           JOIN ${AP}.post_run_queue q ON q.assignment_ids ? a.id
          WHERE cp.campaign_id = $1
            AND q.status IN ('queued', 'running')
       ) AS busy`,
      [campaignId],
    );
    if (busy.rows[0]?.busy) {
      await client.query('ROLLBACK');
      return false;
    }
    const workers = await client.query<{ name: string }>(
      `SELECT name FROM workers
        WHERE last_seen > now() - interval '2 minutes'
          AND COALESCE((meta->'image_generation'->>'configured')::boolean, false)
          AND COALESCE(meta->'image_generation'->>'model', '') = 'gpt-image-2'
          AND COALESCE(meta->'types', '[]'::jsonb) ? 'draft'
          AND ($1 = '' OR COALESCE(meta->>'build_sha', '') = $1)
          AND COALESCE(meta->>'content_pipeline', '') = $2
        ORDER BY last_seen DESC LIMIT 1`,
      [REQUIRED_WORKER_BUILD_SHA, REQUIRED_CONTENT_PIPELINE],
    );
    if (!workers.rows[0]) {
      await client.query(
        `UPDATE recruit_campaigns
            SET status='needs_input',
                status_note='เครื่องสร้าง Content ยังไม่ได้รีเฟรชเป็นรุ่นที่สร้างรูปตามตำแหน่งด้วย gpt-image-2 จึงยังไม่ส่งงานเพื่อป้องกันรูปผิด',
                updated_at=now()
          WHERE id=$1`,
        [campaignId],
      );
      await client.query('COMMIT');
      return false;
    }
    await client.query(
      `UPDATE recruit_campaigns SET status = 'drafting', status_note = NULL, updated_at = now() WHERE id = $1`,
      [campaignId],
    );
    await client.query(
      `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker)
       VALUES ('draft', 'orchestrator', $1, $2, '{}'::jsonb, $3, $4)`,
      [`orchestrator:${campaignId}`, campaignId, ownerUser, workers.rows[0].name],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * ส่งงานเปลี่ยนเฉพาะภาพของ Content เดิมเข้าคิว. Caption, ข้อความบนภาพ, Logo
 * และสถานะอนุมัติจะไม่ถูกแตะ จึงปลอดภัยกว่าการสั่งสร้าง Content ใหม่ทั้งร่าง.
 */
export async function enqueueContentImageRegeneration(contentId: string, campaignId: string, ownerUser: string | null): Promise<boolean> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const content = await client.query<{ id: string }>(
      `SELECT cc.id
         FROM campaign_contents cc
         JOIN recruit_campaigns c ON c.id=cc.campaign_id
        WHERE cc.id=$1 AND cc.campaign_id=$2 AND cc.status='draft'
        FOR UPDATE`,
      [contentId, campaignId],
    );
    if (!content.rows[0]) throw new Error('ร่างนี้ไม่อยู่ในสถานะที่เปลี่ยนภาพได้');
    const alreadyQueued = await client.query<{ busy: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM work_queue
          WHERE ref_id=$1 AND type='regenerate_image' AND status IN ('queued','running')
       ) AS busy`,
      [contentId],
    );
    if (alreadyQueued.rows[0]?.busy) {
      await client.query('COMMIT');
      return false;
    }
    const workers = await client.query<{ name: string }>(
      `SELECT name FROM workers
        WHERE last_seen > now() - interval '2 minutes'
          AND COALESCE((meta->'image_generation'->>'configured')::boolean, false)
          AND COALESCE(meta->'image_generation'->>'model', '') = 'gpt-image-2'
          AND COALESCE(meta->'types', '[]'::jsonb) ? 'regenerate_image'
          AND ($1 = '' OR COALESCE(meta->>'build_sha', '') = $1)
          AND COALESCE(meta->>'content_pipeline', '') = $2
        ORDER BY last_seen DESC LIMIT 1`,
      [REQUIRED_WORKER_BUILD_SHA, REQUIRED_CONTENT_PIPELINE],
    );
    if (!workers.rows[0]) throw new Error('เครื่องสร้างรูปยังไม่ออนไลน์ในรุ่นที่รองรับการคิดภาพใหม่');
    await client.query(
      `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker)
       VALUES ('regenerate_image', 'orchestrator', $1, $2, $3::jsonb, $4, $5)`,
      [`content-image:${contentId}`, contentId, JSON.stringify({ campaignId }), ownerUser, workers.rows[0].name],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** นำ assignment เดิมที่โพสต์ไม่สำเร็จกลับเข้าคิว โดยไม่สร้าง Content/Job ซ้ำ. */
export async function retryCampaignPost(campaignId: string, requestedBy: string | null) {
  const rows = await q<CampaignPostQueueState>(
    `SELECT cp.campaign_id, q.id AS queue_id, a.id AS assignment_id, q.user_id,
            q.status, NULLIF(COALESCE(q.error, ''), '') AS error,
            q.created_at, q.finished_at
       FROM campaign_posts cp
       JOIN ${AP}.assignments a ON a.job_ids ? cp.job_ref
       JOIN ${AP}.post_run_queue q ON q.assignment_ids ? a.id
      WHERE cp.campaign_id = $1
      ORDER BY q.created_at DESC
      LIMIT 1`,
    [campaignId],
  );
  const latest = rows[0];
  if (!latest) throw new Error('ไม่พบงานโพสต์เดิมสำหรับลองใหม่');
  if (latest.status === 'queued' || latest.status === 'running') return latest.queue_id;
  if (latest.status !== 'failed' && latest.status !== 'cancelled') {
    throw new Error(`งานโพสต์สถานะ ${latest.status} ไม่สามารถลองใหม่ได้`);
  }
  const queueId = autopostId();
  await q(
    `INSERT INTO ${AP}.post_run_queue (id, assignment_ids, user_id, status, requested_by, message)
     VALUES ($1, $2::jsonb, $3, 'queued', $4, $5)`,
    [queueId, JSON.stringify([latest.assignment_id]), latest.user_id, requestedBy || 'orchestrator', `retry orchestrator campaign ${campaignId}`],
  );
  return queueId;
}

// --- หน้า /autopost: Content รออนุมัติ + คิวโพสต์ ---
export type PendingApproval = {
  id: string;
  campaign_id: string;
  version: number;
  caption: string | null;
  has_image: boolean;
  title: string | null;
  request_no: string | null;
  quality_status: 'pending' | 'pass' | 'warning' | 'fail';
  quality_score: number | null;
  quality_checks: ContentQualityResult | null;
};

/** ร่างคอนเทนต์ที่รออนุมัติ (campaign อยู่สถานะ pending_approval) — เก่าก่อน. */
export async function listPendingApprovalContents(): Promise<PendingApproval[]> {
  try {
    const rows = await q<PendingApproval & { campaign: CampaignRow; poster_fields: PosterFields | null; image_generation_ok: boolean; gen_notes: Record<string, any> | null }>(
      `SELECT cc.id, cc.campaign_id, cc.version, cc.caption,
              (cc.image_bytes IS NOT NULL) AS has_image, c.title, c.request_no,
              cc.quality_status, cc.quality_score, cc.quality_checks, cc.poster_fields,
              COALESCE((cc.gen_notes->'image_generation'->>'ok')::boolean,false) AS image_generation_ok,
              cc.gen_notes, to_jsonb(c.*) AS campaign
         FROM campaign_contents cc
         JOIN recruit_campaigns c ON c.id = cc.campaign_id
        WHERE cc.status = 'draft' AND c.status = 'pending_approval'
        ORDER BY cc.created_at ASC`,
    );
    return rows.map(({ campaign, poster_fields, image_generation_ok, gen_notes, ...row }) => {
      try {
        const quality = evaluateContentQuality({
          campaign,
          caption: row.caption,
          posterFields: poster_fields ?? row.quality_checks?.posterFields ?? null,
          imageReady: row.has_image && image_generation_ok,
          researchGate: gen_notes?.research_gate ?? null,
        });
        const view = operatorFacingQuality(quality);
        return { ...row, quality_status: view.status, quality_score: view.score, quality_checks: view };
      } catch {
        return row;
      }
    });
  } catch {
    return [];
  }
}

export type PostQueueRow = {
  id: string;
  status: string;
  account: string | null;
  job_title: string | null;
  created_at: string;
};

/** คิวโพสต์ (queued/running) เรียงตามเวลาเข้าคิว — worker รันตามลำดับนี้ บัญชีละ 1 งานพร้อมกัน. guarded — [] ถ้า schema ไม่พร้อม. */
export async function postQueueList(): Promise<PostQueueRow[]> {
  try {
    return await q<PostQueueRow>(
      `SELECT q.id, q.status, q.created_at,
              COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS account,
              j.title AS job_title
         FROM ${AP}.post_run_queue q
         LEFT JOIN ${AP}.users u ON u.id = q.user_id
         LEFT JOIN ${AP}.assignments a ON a.id = (q.assignment_ids->>0)
         LEFT JOIN ${AP}.jobs j ON j.id = (a.job_ids->>0)
        WHERE q.status IN ('queued', 'running')
        ORDER BY q.created_at ASC`,
    );
  } catch {
    return [];
  }
}

/** enqueue งานวัดผล engagement ของ campaign (worker draining ทำได้ ไม่ต้อง browser). */
export async function enqueueMeasureForCampaign(campaignId: string, ownerUser: string | null = null) {
  await q(
    `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user)
     SELECT 'measure', 'orchestrator', $1, $2, '{}'::jsonb, $3
      WHERE NOT EXISTS (
        SELECT 1 FROM work_queue w
         WHERE w.ref_id = $2 AND w.type = 'measure' AND w.status IN ('queued','running'))`,
    [`orchestrator:${campaignId}`, campaignId, ownerUser],
  );
}

export type CampaignPostRow = {
  id: string;
  content_id: string | null;
  platform: string;
  account_ref: string | null;
  post_link: string | null;
  posted_at: string | null;
  comments: number;
  lead_count: number;
  likes: number;
  shares: number;
  engagement_score: number | null;
  verdict: string;
  measured_at: string | null;
};

/** โพสต์จริง + engagement ที่วัดได้ ของ campaign (ใหม่สุดก่อน). */
export async function listCampaignPosts(campaignId: string) {
  return q<CampaignPostRow>(
    `SELECT id, content_id, platform, account_ref, post_link, posted_at,
            comments, lead_count, likes, shares, engagement_score, verdict, measured_at
       FROM campaign_posts WHERE campaign_id = $1 ORDER BY created_at DESC`,
    [campaignId],
  );
}

// --- Worker heartbeat (schema-011 + autopost.workers) — เครื่องไหนยังมีชีวิต ---
export type WorkerHeartbeat = {
  name: string;
  kind: string; // scraper | autopost
  last_seen: string;
  online: boolean; // last_seen ใหม่กว่า 2 นาที (heartbeat เขียนทุก ~15 วิ)
  meta: Record<string, unknown> | null;
};

/** รวม worker ทั้งสองฝั่ง (scraper + autopost) เพื่อโชว์บนศูนย์งาน. fail-soft: ตารางยังไม่มี = list ว่าง */
export async function listWorkerHeartbeats(): Promise<WorkerHeartbeat[]> {
  const out: WorkerHeartbeat[] = [];
  for (const src of ['workers', `${AP}.workers`]) {
    try {
      const rows = await q<WorkerHeartbeat>(
        `SELECT name, kind, last_seen, (last_seen > now() - interval '2 minutes') AS online, meta
           FROM ${src} ORDER BY name`,
      );
      out.push(...rows);
    } catch {
      /* ตารางยังไม่ถูก migrate — ข้าม */
    }
  }
  return out;
}

export type WorkerCodeUpdate = {
  worker: string;
  machine: string;
  jobId: string;
  prior_sha: string | null;
  /** Mac: อัปเดตทั้งเครื่อง (Scrap + Autopost) · เครื่องอื่น: อัปเดตเฉพาะ Scrap slot นั้น */
  whole_machine: boolean;
};

/**
 * สั่งเครื่อง Scrap ที่ออนไลน์ให้ดึงโค้ดล่าสุดแล้วเปิดตัวเองใหม่ (งาน update_code ในคิว).
 * Mac สั่งครั้งเดียวต่อเครื่อง เพราะคำสั่งเดียวปิด-เปิดทั้งเครื่อง ถ้าสั่งทุก slot เครื่องจะรีสตาร์ตซ้ำ
 * งาน update_code ที่ยังรออยู่ของ slot เดียวกันไม่สั่งซ้ำ
 */
export async function enqueueWorkerCodeUpdate(only: string[] = []): Promise<{
  enqueued: WorkerCodeUpdate[];
  online: { name: string; build_sha: string | null }[];
  /** งานโพสต์ที่กำลังวิ่ง — มากกว่า 0 = ไม่สั่งอัปเดต (ปิดเครื่องกลางโพสต์ = โพสต์ค้างครึ่งทาง) */
  posting: number;
}> {
  const [busy] = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${AP}.post_run_queue WHERE status = 'running'`,
  );
  if ((busy?.n ?? 0) > 0) return { enqueued: [], online: [], posting: busy.n };
  const online = await q<{ name: string; build_sha: string | null; machine: string | null; platform: string | null }>(
    `SELECT name, meta->>'build_sha' AS build_sha, NULLIF(meta->>'machine_name', '') AS machine, meta->>'platform' AS platform
       FROM workers
      WHERE kind = 'scraper'
        AND last_seen > now() - interval '2 minutes'
        AND name ~ 'scraper-[0-9]+$'
        AND NOT EXISTS (
          SELECT 1 FROM work_queue w
           WHERE w.type = 'update_code' AND w.status IN ('queued', 'running') AND w.preferred_worker = workers.name)
      ORDER BY name`,
  );
  const wanted = only.length ? online.filter((w) => only.includes(w.name)) : online;
  const macDone = new Set<string>();
  const targets = wanted.filter((w) => {
    if (w.platform !== 'darwin') return true;
    const key = (w.machine || w.name).toLowerCase();
    if (macDone.has(key)) return false;
    macDone.add(key);
    return true;
  });
  const enqueued: WorkerCodeUpdate[] = [];
  for (const w of targets) {
    const rows = await q<{ id: string }>(
      `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker, priority)
       VALUES ('update_code', 'system', $1, NULL, $2::jsonb, NULL, $3, 2000)
       RETURNING id`,
      [
        `system:update_code:${w.name}:${Date.now()}`,
        JSON.stringify({ restart: true, requested_at: new Date().toISOString() }),
        w.name,
      ],
    );
    enqueued.push({
      worker: w.name,
      machine: w.machine || w.name,
      jobId: rows[0].id,
      prior_sha: w.build_sha,
      whole_machine: w.platform === 'darwin',
    });
  }
  return { enqueued, online: online.map((w) => ({ name: w.name, build_sha: w.build_sha })), posting: 0 };
}

export type MachineStatusRow = {
  name: string;
  kind: 'autopost' | 'scraper';
  online: boolean;
  last_seen: string;
  build_sha: string | null;
  /** งานโพสต์ที่กำลังรันบนเครื่องนี้ / ที่รอเครื่องนี้ */
  running: number;
  queued: number;
  concurrency: number | null;
  /** เครื่อง Scrap: AI ที่ใช้ได้ตอนนี้ (null = เครื่องรุ่นเก่ายังไม่ส่งข้อมูลนี้) */
  ai: {
    text_model: string | null;
    ocr_model: string | null;
    pdf_tool: boolean;
    /** เซิร์ฟเวอร์ AI บริษัทตอบใน 30 วิ (null = ยังไม่ได้ลอง/เครื่องรุ่นเก่า) */
    local_ok: boolean | null;
    /** DeepSeek สำรอง: no_key | ok | error (null = เครื่องรุ่นเก่า) */
    deepseek: 'no_key' | 'ok' | 'error' | null;
    deepseek_model: string | null;
    deepseek_error: string | null;
    /** รุ่นที่บัญชีมีให้เลือก (ไม่มีคำนำหน้า deepseek:) */
    deepseek_models: string[];
  } | null;
};

function machineAi(raw: unknown): MachineStatusRow['ai'] {
  if (!raw || typeof raw !== 'object') return null;
  const ai = raw as Record<string, unknown>;
  return {
    text_model: typeof ai.text_model === 'string' ? ai.text_model : null,
    ocr_model: typeof ai.ocr_model === 'string' ? ai.ocr_model : null,
    pdf_tool: ai.pdf_tool === true,
    local_ok: typeof ai.local_ok === 'boolean' ? ai.local_ok : null,
    deepseek: ai.deepseek === 'no_key' || ai.deepseek === 'ok' || ai.deepseek === 'error' ? ai.deepseek : null,
    deepseek_model: typeof ai.deepseek_model === 'string' ? ai.deepseek_model : null,
    deepseek_error: typeof ai.deepseek_error === 'string' ? ai.deepseek_error : null,
    deepseek_models: Array.isArray(ai.deepseek_models) ? ai.deepseek_models.filter((m): m is string => typeof m === 'string') : [],
  };
}

/** สถานะเครื่องสำหรับแถบบนหน้าเว็บ — ซ่อนเครื่องที่เงียบเกิน 7 วัน (เครื่องเก่าที่เลิกใช้) */
export async function listMachineStatus(): Promise<{ machines: MachineStatusRow[]; retired: { name: string; kind: 'autopost' | 'scraper' }[] }> {
  const beats = await listWorkerHeartbeats();
  const recent = beats.filter((w) => Date.now() - new Date(w.last_seen).getTime() < 7 * 86_400_000);
  const load = await q<{ machine: string; running: number; queued: number }>(
    `SELECT machine, count(*) FILTER (WHERE status='running')::int AS running, count(*) FILTER (WHERE status='queued')::int AS queued
       FROM (
         SELECT r.status,
                lower(CASE WHEN r.status='running' THEN regexp_replace(COALESCE(r.worker_id, ''), '-[0-9]+$', '')
                           ELSE COALESCE(NULLIF(TRIM(r.target_worker), ''), NULLIF(TRIM(u.preferred_worker), ''), '') END) AS machine
           FROM ${AP}.post_run_queue r LEFT JOIN ${AP}.users u ON u.id = r.user_id
          WHERE r.status IN ('running', 'queued') AND COALESCE(r.mode, 'post') = 'post'
       ) x
      GROUP BY machine`,
  ).catch(() => []);
  const loadBy = new Map(load.map((l) => [l.machine, l]));
  const machines: MachineStatusRow[] = recent
    .map((w) => {
      const kind = w.kind === 'autopost' ? 'autopost' : 'scraper';
      const l = kind === 'autopost' ? loadBy.get(w.name.toLowerCase()) : undefined;
      const meta = w.meta ?? {};
      return {
        name: w.name,
        kind,
        online: w.online,
        last_seen: w.last_seen,
        build_sha: typeof meta.build_sha === 'string' && meta.build_sha ? meta.build_sha : null,
        running: l?.running ?? 0,
        queued: l?.queued ?? 0,
        concurrency: Number(meta.concurrency) || null,
        ai: machineAi(meta.ai),
      } satisfies MachineStatusRow;
    })
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'autopost' ? -1 : 1));
  const retired = beats
    .filter((w) => !recent.includes(w))
    .map((w) => ({ name: w.name, kind: (w.kind === 'autopost' ? 'autopost' : 'scraper') as 'autopost' | 'scraper' }));
  return { machines, retired };
}

export type WorkflowReadinessSnapshot = WorkflowReadiness & { workers: WorkerHeartbeat[] };

/** ตรวจความพร้อมครบเส้นแบบ read-only สำหรับศูนย์งาน. ทุกจุด fail-soft แต่รายงานว่าไม่พร้อมแทนการเงียบ. */
export async function getWorkflowReadiness(): Promise<WorkflowReadinessSnapshot> {
  const [workers, facebookAccounts, queue, postQueue, inconsistent, selftest, contentOutput, scrapeOutput, recentPostRuns] = await Promise.all([
    listWorkerHeartbeats(),
    listFacebookAccounts(),
    q<{ queued: number; oldest_queued_minutes: number | null; stale_running: number; stalled_progress: number; errors_24h: number; resolved_errors_24h: number }>(
      `SELECT
         count(*) FILTER (WHERE status='queued')::int AS queued,
         EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status='queued'))) / 60 AS oldest_queued_minutes,
         count(*) FILTER (WHERE status='running' AND locked_at < now() - interval '30 minutes')::int AS stale_running,
         count(*) FILTER (
           WHERE status='running' AND type='scrape'
             -- A shortage of matching resumes is a business outcome, not a
             -- stuck worker.  Only fail readiness when the active scrape run
             -- itself stopped reporting.  A queue lease can keep renewing while
             -- a browser is hung, so it is intentionally not the primary signal.
             AND COALESCE(
               (SELECT max(r.heartbeat_at)
                  FROM scrape_runs r
                 WHERE r.task_id::text=work_queue.ref_id
                   AND r.status='running'),
               locked_at,
               started_at,
               created_at
             ) < now() - interval '10 minutes'
         )::int AS stalled_progress,
         count(*) FILTER (
           WHERE status='error'
             AND finished_at > now() - interval '24 hours'
             AND NOT EXISTS (
               SELECT 1
                 FROM work_queue retry
                WHERE retry.ref_id=work_queue.ref_id
                  AND retry.type=work_queue.type
                  AND retry.status='done'
                  AND retry.finished_at > work_queue.finished_at
             )
         )::int AS errors_24h,
         count(*) FILTER (
           WHERE status='error'
             AND finished_at > now() - interval '24 hours'
             AND EXISTS (
               SELECT 1
                 FROM work_queue retry
                WHERE retry.ref_id=work_queue.ref_id
                  AND retry.type=work_queue.type
                  AND retry.status='done'
                  AND retry.finished_at > work_queue.finished_at
             )
         )::int AS resolved_errors_24h
       FROM work_queue`,
    ).then((rows) => rows[0] ?? {}).catch(() => ({})),
    q<{ queued: number; running: number; failed_24h: number }>(
      `SELECT
         count(*) FILTER (WHERE status='queued')::int AS queued,
         count(*) FILTER (WHERE status='running')::int AS running,
         count(*) FILTER (WHERE status IN ('failed','cancelled') AND COALESCE(finished_at, created_at) > now() - interval '24 hours')::int AS failed_24h
       FROM ${AP}.post_run_queue`,
    ).then((rows) => rows[0] ?? {}).catch(() => ({})),
    q<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM recruit_campaigns c
         JOIN "jarvis_rm".job_posting_requests r ON r.request_no=c.request_no
        WHERE r.status IN ('cancelled','rejected')
          AND c.status NOT IN ('done','cancelled')`,
    ).then((rows) => rows[0]?.count ?? 0).catch(() => 0),
    q<{ status: string; finished_at: string | null; last_error: string | null }>(
      `SELECT status, finished_at, last_error
         FROM work_queue WHERE type='selftest'
        ORDER BY created_at DESC LIMIT 1`,
    ).then((rows) => rows[0] ?? null).catch(() => null),
    q<{ passing_with_image: number; verified_generation: number; failed_quality: number }>(
      `SELECT
         count(*) FILTER (WHERE quality_status='pass' AND image_bytes IS NOT NULL)::int AS passing_with_image,
         count(*) FILTER (WHERE quality_status='pass' AND image_bytes IS NOT NULL AND COALESCE((gen_notes->'image_generation'->>'ok')::boolean,false))::int AS verified_generation,
         count(*) FILTER (WHERE quality_status='fail')::int AS failed_quality
       FROM campaign_contents
       WHERE created_at > now() - interval '30 days'`,
    ).then((rows) => rows[0] ?? {}).catch(() => ({})),
    q<{ completed: number; partial: number; error: number }>(
      `SELECT
         count(*) FILTER (WHERE status='done')::int AS completed,
         count(*) FILTER (WHERE status='partial')::int AS partial,
         count(*) FILTER (WHERE status='error')::int AS error
       FROM scrape_tasks
       WHERE created_at > now() - interval '30 days'`,
    ).then((rows) => rows[0] ?? {}).catch(() => ({})),
    q<{ status: string; mode: string }>(
      `SELECT status, COALESCE(mode, 'post') AS mode
         FROM ${AP}.post_run_queue
        WHERE COALESCE(mode, 'post') = 'post'
        ORDER BY created_at DESC LIMIT 3`,
    ).catch(() => []),
  ]);
  return {
    ...evaluateWorkflowReadiness({
      requiredBuildSha: REQUIRED_WORKER_BUILD_SHA,
      modules: PRODUCT_MODULES,
      workers,
      facebookAccounts,
      queue,
      postQueue,
      inconsistentCampaigns: inconsistent,
      lastSelftest: selftest,
      contentOutput,
      scrapeOutput,
      recentPostRuns,
    }),
    workers,
  };
}

/** สร้างงาน smoke test ที่ไม่มีข้อมูลผู้สมัครและไม่แตะ Facebook. */
export async function enqueueWorkflowSelfTest(ownerUser: string | null): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO work_queue
       (id, type, module, connector_key, payload, owner_user, priority, max_attempts)
     VALUES ($1, 'selftest', 'system', 'system:selftest', $2::jsonb, $3, 1000, 1)`,
    [id, JSON.stringify({ started_from: 'work_center', safe: true }), ownerUser],
  );
  return id;
}

export async function getWorkflowSelfTest(id: string) {
  const rows = await q<{ status: string; last_error: string | null }>(
    `SELECT status, last_error FROM work_queue WHERE id=$1 AND type='selftest'`,
    [id],
  );
  return rows[0] ?? null;
}

// --- ช่วงเวลาโพสต์ที่ได้ผล (post_time_insights — best-time-update.mjs อัปเดตรายสัปดาห์) ---
export type BestPostTime = { dow: number; hour: number; posts: number; score: number };

/** ช่วงเวลาที่ engagement/lead ต่อโพสต์สูงสุด (ต้องมี ≥2 โพสต์ในช่วงนั้นถึงนับ) */
export async function listBestPostTimes(limit = 3): Promise<BestPostTime[]> {
  try {
    return await q<BestPostTime>(
      `SELECT dow, hour, posts, score::float AS score
         FROM post_time_insights WHERE posts >= 2 AND score > 0
        ORDER BY score DESC LIMIT $1`,
      [limit],
    );
  } catch {
    return [];
  }
}

/** จำนวนโพสต์ที่ค้าง "รอแอดมินกลุ่มอนุมัติ" ต่อ campaign (จาก post_logs.post_status ของ autopost) */
export async function listCampaignPendingAdminCounts(): Promise<{ campaign_id: string; pending: number }[]> {
  try {
    return await q<{ campaign_id: string; pending: number }>(
      `SELECT cp.campaign_id, count(*)::int AS pending
         FROM campaign_posts cp
         JOIN ${AP}.post_logs pl ON pl.job_id = cp.job_ref
        WHERE pl.post_status = 'รออนุมัติ'
        GROUP BY cp.campaign_id`,
    );
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// แก้ข้อมูลผู้สมัครจากหน้าจอ (ปุ่ม "แก้ไข" ในหน้าผู้สมัคร · ใช้ได้ทั้งคนที่ได้จาก Scrap และจากอัปโหลด)
// ---------------------------------------------------------------------------
const EDITABLE_CANDIDATE_COLS = new Set(TEXT_FIELDS.map((f) => f.key));

/** ทับช่องข้อความตามที่กรอก (ว่าง = ลบค่าเดิม) · เบอร์/อีเมลอัปเดตตัวที่ใช้จับคู่คนซ้ำด้วย */
export async function updateCandidateFields(id: string, values: Record<string, string>): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [key, raw] of Object.entries(values)) {
    if (!EDITABLE_CANDIDATE_COLS.has(key)) continue;
    params.push(raw.trim() || null);
    sets.push(`${key} = $${params.length}`);
  }
  if ('phone' in values) {
    params.push(values.phone.replace(/\D/g, '') || null);
    sets.push(`phone_norm = $${params.length}`);
  }
  if ('email' in values) {
    params.push(values.email.trim().toLowerCase() || null);
    sets.push(`email_norm = $${params.length}`);
  }
  if (!sets.length) return;
  await q(`UPDATE candidates SET ${sets.join(', ')}, last_updated_at = now() WHERE id = $1`, params);
}
