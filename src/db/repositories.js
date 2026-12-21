import { randomUUID } from 'node:crypto';
import { query, withTransaction } from './pool.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { dropUnstorablePhone, isSitePhone } from '../core/candidate-phone.js';
import { dropUnstorableEmail, isPlaceholderEmail } from '../core/candidate-email.js';
import { POSTER_TEMPLATE_ID, normalizePosterStandard } from '../core/poster-template.js';

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------
export async function createConnector({ platform, label, username, password, scrapeLimit = 15, dailyCap = 200, settings = {} }) {
  const { rows } = await query(
    `INSERT INTO connectors (platform, label, username, password_enc, scrape_limit, daily_cap, settings)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [platform, label, username, encryptSecret(password), scrapeLimit, dailyCap, settings],
  );
  return rows[0].id;
}

export async function listConnectors({ platform, enabledOnly = false } = {}) {
  // บัญชีที่กดลบแล้ว (deleted_at) ไม่ขึ้นที่ไหนอีก — ข้อมูลที่ผูกอยู่ยังเก็บไว้
  const where = [`to_jsonb(connectors)->>'deleted_at' IS NULL`];
  const params = [];
  if (platform) { params.push(platform); where.push(`platform = $${params.length}`); }
  if (enabledOnly) where.push('enabled = true');
  const sql = `SELECT * FROM connectors ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY platform, label`;
  const { rows } = await query(sql, params);
  return rows.map(decorateConnector);
}

export async function getConnector(id) {
  const { rows } = await query('SELECT * FROM connectors WHERE id = $1', [id]);
  return rows[0] ? decorateConnector(rows[0]) : null;
}

function decorateConnector(row) {
  return { ...row, password: () => decryptSecret(row.password_enc) };
}

export async function saveConnectorSession(id, sessionState) {
  await query('UPDATE connectors SET session_state = $2, last_login_at = now(), updated_at = now() WHERE id = $1', [id, sessionState]);
}

/** เวลาที่บัญชีนี้พ้นการพัก (อ่านสดจากฐาน) — null = ไม่ได้พัก */
export async function getConnectorCooldownUntil(id) {
  const { rows } = await query('SELECT cooldown_until FROM connectors WHERE id = $1 AND cooldown_until > now()', [id]);
  return rows[0]?.cooldown_until ? new Date(rows[0].cooldown_until) : null;
}

/**
 * สถานะบัญชีที่อ่านจากเว็บ (JobThai: เครดิตดูเบอร์ที่เหลือ + วันหมดสมาชิก) เก็บใน settings.account_status
 * หน้าบัญชีอ่านไปโชว์ ไม่ต้องให้คนจำ/เข้าไปดูเองที่เว็บ (บัญชี JobThai หมดอายุ 23 ต.ค. 2569 ไม่มีใครรู้ 1 เดือน)
 */
export async function saveConnectorAccountStatus(id, status) {
  await query(
    `UPDATE connectors SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object('account_status', $2::jsonb)
      WHERE id = $1`,
    [id, JSON.stringify(status)],
  );
}

export async function setConnectorCooldown(id, until) {
  await query('UPDATE connectors SET cooldown_until = $2, updated_at = now() WHERE id = $1', [id, until]);
}

/** Resumes opened by this connector since midnight (Asia/Bangkok).
 *  Count from scrape_runs.opened_count — NOT candidate_sources.last_seen_at —
 *  so repair/enrich touching last_seen_at cannot exhaust the daily cap. */
export async function countScrapedToday(connectorId) {
  const { rows } = await query(
    `SELECT COALESCE(SUM(opened_count), 0)::int AS n FROM scrape_runs
      WHERE connector_id = $1
        AND started_at >= ((now() AT TIME ZONE 'Asia/Bangkok')::date::timestamp AT TIME ZONE 'Asia/Bangkok')`,
    [connectorId],
  );
  return rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Scrape tasks
// ---------------------------------------------------------------------------
export async function createTask(t) {
  const { rows } = await query(
    `INSERT INTO scrape_tasks (name, connector_id, mode, target_count, updated_since, criteria, enabled)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [t.name, t.connectorId, t.mode ?? 'count', t.targetCount ?? null, t.updatedSince ?? null,
     t.criteria ?? {}, t.enabled ?? true],
  );
  return rows[0].id;
}

export async function listTasks() {
  const { rows } = await query(
    `SELECT t.*, c.label AS connector_label, c.platform
       FROM scrape_tasks t JOIN connectors c ON c.id = t.connector_id
      ORDER BY t.created_at DESC`,
  );
  return rows;
}

/** งานที่ถูกสั่งรันแล้ว (queued) — ไม่มีรอบตั้งเวลาซ้ำแล้ว เจ้าของสั่งถอด 11 พ.ย. 2569 */
export async function dueTasks() {
  const { rows } = await query(
    `SELECT * FROM scrape_tasks t
      WHERE t.enabled = true
        AND t.status = 'queued'
        -- skip tasks already handled by the unified work_queue runner (no double-run)
        AND NOT EXISTS (
          SELECT 1 FROM work_queue w
           WHERE w.ref_id = t.id::text AND w.status IN ('queued', 'running'))
      ORDER BY t.created_at`,
  );
  return rows;
}

/** งานยังเปิดอยู่ไหม — คนกด "ปิดงานนี้" ระหว่างรัน เครื่องต้องหยุดก่อนเปิดเรซูเม่ถัดไป */
export async function isTaskEnabled(id) {
  const { rows } = await query('SELECT enabled FROM scrape_tasks WHERE id = $1', [id]);
  return rows[0]?.enabled !== false;
}

/** Fetch a single scrape task by id (used by the work_queue runner via ref_id). */
export async function getTaskById(id) {
  const { rows } = await query('SELECT * FROM scrape_tasks WHERE id = $1', [id]);
  return rows[0] ?? null;
}

/**
 * Atomically reserve a task before starting its pipeline.  The queue lease alone
 * is not sufficient here: a dead worker can be reclaimed while its old browser
 * process is still unwinding.  Without this gate both processes would create
 * scrape_runs for the same task.
 */
export async function claimTaskExecution(id) {
  const { rows } = await query(
    `UPDATE scrape_tasks
        SET status='running', phase=CASE WHEN phase='idle' THEN 'starting' ELSE phase END,
            updated_at=now()
      WHERE id=$1 AND status IN ('idle','queued','done','error')
      RETURNING *`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * งานค้างสถานะ "กำลังค้น" โดยไม่มีเครื่องไหนถือคิวอยู่ (เครื่องเริ่มใหม่กลางงาน) → คืนเวลาที่ตัวคืนงานค้าง
 * (recoverStaleRunningTasks, 10 นาที) จะปล่อยงานนี้ · มีอีกคิวถือจริง = คิวซ้ำ คืน null
 * นับคิวที่ running ได้ไม่เกิน 1 เพราะคิวที่กำลังถามอยู่ก็ running อยู่เอง
 * 9 ธ.ค. 2569: อัปเดตโค้ดกลางงาน "งานตัดไม้ใหญ่" คิวถูกปิดว่า "รันอยู่แล้วในอีกช่อง" ทั้งที่ไม่มีใครรัน งานหายจากคิว
 */
export async function orphanedTaskRetryAt(id) {
  const { rows } = await query(
    `SELECT t.updated_at + interval '10 minutes 30 seconds' AS retry_at
       FROM scrape_tasks t
      WHERE t.id=$1 AND t.status='running'
        AND (SELECT count(*) FROM work_queue w
              WHERE w.type='scrape' AND w.ref_id=t.id::text AND w.status='running') <= 1`,
    [id],
  );
  return rows[0]?.retry_at ?? null;
}

/** Enqueue a job into the unified work_queue. Returns the new row id. */
export async function enqueueWorkTask({ type, module, connectorKey, refId = null, payload = {}, ownerUser = null, preferredWorker = null, priority = 0 }) {
  const { rows } = await query(
    `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker, priority)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [type, module, connectorKey, refId, payload, ownerUser, preferredWorker, priority],
  );
  return rows[0].id;
}

export async function markTaskRunning(id, target, { resume = false } = {}) {
  if (resume) {
    await query(
      `UPDATE scrape_tasks SET status='running', phase='scraping', progress_target=$2, last_error=NULL, updated_at=now() WHERE id=$1`,
      [id, target],
    );
    return;
  }
  await query(`UPDATE scrape_tasks SET status='running', phase='scraping', progress_got=0, progress_target=$2, last_error=NULL, updated_at=now() WHERE id=$1`, [id, target]);
}
/** Move a running task to a new phase and reset its progress counter. */
export async function setTaskPhase(id, phase, target = 0) {
  await query(`UPDATE scrape_tasks SET phase=$2, progress_got=0, progress_target=$3, updated_at=now() WHERE id=$1`, [id, phase, target]);
}
export async function bumpTaskProgress(id, got) {
  await query(`UPDATE scrape_tasks SET progress_got=$2, updated_at=now() WHERE id=$1`, [id, got]);
}
export async function touchTask(id) {
  await query(`UPDATE scrape_tasks SET updated_at=now() WHERE id=$1`, [id]);
}
export async function setTaskProgressTarget(id, target) {
  await query(`UPDATE scrape_tasks SET progress_target=$2, updated_at=now() WHERE id=$1`, [id, target]);
}
/**
 * Unstick tasks whose worker died or hung (no heartbeat for maxStaleMin).
 * The legacy tasks-worker polls scrape_tasks itself, so it requeues. The
 * unified runner only executes work_queue rows: a task set to 'queued' with no
 * queued job would sit forever, so with requeue=false it becomes 'error' and
 * the web shows "รันตอนนี้" again — unless a queued job is already waiting.
 */
export async function recoverStaleRunningTasks(maxStaleMin = 10, { requeue = true } = {}) {
  const { rows } = await query(
    `WITH stale AS (
       SELECT t.id,
              ($3::boolean OR EXISTS (
                SELECT 1 FROM work_queue w
                 WHERE w.type='scrape' AND w.ref_id=t.id::text AND w.status='queued'
              )) AS requeue
         FROM scrape_tasks t
        WHERE t.status='running'
          AND t.updated_at < now() - ($1::text || ' minutes')::interval
          -- A unified queue worker renews its lease while the browser is alive.
          -- Never steal the task from that worker; recoverStale() resets the
          -- queue row first when the worker really died.
          AND NOT EXISTS (
            SELECT 1 FROM work_queue w
             WHERE w.type='scrape'
               AND w.ref_id=t.id::text
               AND w.status='running'
          )
        FOR UPDATE OF t
     ), recovered AS (
       UPDATE scrape_tasks t
          SET status=CASE WHEN s.requeue THEN 'queued' ELSE 'error' END,
              phase=CASE WHEN s.requeue THEN 'idle' ELSE 'error' END,
              progress_got=0,
              progress_target=COALESCE(t.target_count, 0),
              last_error=CASE WHEN s.requeue THEN $2 ELSE $4 END,
              updated_at=now()
         FROM stale s
        WHERE t.id = s.id
        RETURNING t.id, t.name
     ), abandoned_runs AS (
       UPDATE scrape_runs r
          SET status='failed', finished_at=now(),
              error=COALESCE(r.error, 'worker stopped responding; task recovered automatically')
        WHERE r.status='running'
          AND r.task_id IN (SELECT id FROM recovered)
        RETURNING r.id
     )
     SELECT id, name FROM recovered`,
    [
      String(maxStaleMin),
      `ค้างนานเกิน ${maxStaleMin} นาที — จะลองรันใหม่อัตโนมัติ`,
      requeue,
      `ค้างนานเกิน ${maxStaleMin} นาทีและไม่มีงานรอในคิว — กด “รันตอนนี้” เพื่อลองใหม่`,
    ],
  );
  return rows;
}
export async function finishTask(id, { status, phase, runId, error }) {
  await query(
    `UPDATE scrape_tasks SET status=$2, phase=$3, last_run_id=$4, last_run_at=now(), last_error=$5, next_run_at=NULL, updated_at=now() WHERE id=$1`,
    [id, status, phase ?? (status === 'error' ? 'error' : 'done'), runId ?? null, error ?? null],
  );
}
export async function queueTask(id) {
  await query(`UPDATE scrape_tasks SET status='queued', phase='idle', enabled=true, updated_at=now() WHERE id=$1`, [id]);
}

/** Store the AI adjacent-position plan (family + tiers + what was auto-expanded). */
export async function setTaskAdjacentPlan(id, plan) {
  await query(`UPDATE scrape_tasks SET adjacent_plan=$2, updated_at=now() WHERE id=$1`, [id, plan]);
}

/** Exact qualified result count. One candidate counts once across retries/search terms/platform pages. */
/**
 * คนผ่านเกณฑ์ของงานนี้ · since = นับเฉพาะคนที่เจอตั้งแต่เวลานั้น (รอบที่สั่งจาก Jarvis — taskRoundStart)
 * เจ้าของ 8 ธ.ค. 2569: กด "สั่งใหม่" แล้ว Jarvis ขึ้น "ได้ครบ 20/20" แต่ไม่มีชื่อเลย 6 รอบ (LAM6911003/004)
 * เพราะงานหนึ่งต่อเลขใบขอ นับคน 20 คนของรอบ 30 พ.ย. ซ้ำ แล้วปิดงานทันทีโดยไม่ค้น
 */
export async function countTaskCandidates(taskId, since = null) {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM scrape_task_candidates
      WHERE task_id=$1 AND qualification_status='qualified'
        AND ($2::timestamptz IS NULL OR first_matched_at >= $2::timestamptz)`,
    [taskId, since],
  );
  return rows[0]?.n ?? 0;
}

export async function taskCandidateStats(taskId, since = null) {
  const { rows } = await query(
    `SELECT
       count(*) FILTER (WHERE qualification_status='qualified')::int AS qualified,
       count(*) FILTER (WHERE qualification_status='needs_review')::int AS needs_review,
       count(*) FILTER (WHERE qualification_status='rejected')::int AS rejected,
       count(*)::int AS total
     FROM scrape_task_candidates
     WHERE task_id=$1 AND ($2::timestamptz IS NULL OR first_matched_at >= $2::timestamptz)`,
    [taskId, since],
  );
  return rows[0] ?? { qualified: 0, needs_review: 0, rejected: 0, total: 0 };
}

/**
 * เวลาที่สั่งรอบล่าสุดของงานที่มาจาก Jarvis (แถวใบขอ Scrap ล่าสุดของเลขนี้) · งานที่สร้างในระบบเราเอง = null (นับทั้งหมดแบบเดิม)
 * นิยามเดียวกับที่ Jarvis แสดงรายชื่อตามรอบ (คนที่เจอหลังกดสั่งรอบนั้น) และกับที่เราเขียนผลกลับ (jarvis-scrape-status.js)
 */
export async function taskRoundStart(task) {
  const no = String(task?.source_request_no ?? '').trim();
  if (!no) return null;
  const { rows } = await query(
    `SELECT max(r.created_at) AS at FROM "jarvis_rm".job_posting_requests r
      WHERE r.request_no = $1 AND to_jsonb(r)->>'request_type' = 'scraping'`,
    [no],
  );
  return rows[0]?.at ?? null;
}

/** Platform resume IDs already counted for this task, so retries can search past them without reopening them. */
/**
 * บัญชีนี้เพิ่งเปิดเบอร์ผู้สมัครได้ (ภายใน 3 ชม.) — ใช้แยก "บัญชีเปิดเบอร์ไม่ได้ทั้งบัญชี" ออกจาก "ผู้สมัครบางคนไม่เปิดเบอร์"
 * นับจาก scrape_runs.reason_counts.contact_shown ที่ตัวรันบันทึกทุกรอบ
 */
export async function connectorRevealedRecently(connectorId, hours = 3) {
  if (!connectorId) return false;
  const { rows } = await query(
    `SELECT 1 FROM scrape_runs
      WHERE connector_id = $1 AND started_at > now() - make_interval(hours => $2::int)
        AND COALESCE((reason_counts->>'contact_shown')::int, 0) > 0
      LIMIT 1`,
    [connectorId, hours],
  );
  return rows.length > 0;
}

export async function taskExternalIds(taskId, platform) {
  if (!taskId) return [];
  // รวมเรซูเม่ที่รอบก่อนของใบนี้เปิดแล้วไม่บันทึก (ไม่มีชื่อ นามสกุล หรือช่องทางติดต่อ) — ไม่เปิดซ้ำให้เสียโควต้า
  const { rows } = await query(
    `SELECT s.external_id
       FROM scrape_task_candidates tc
       JOIN candidate_sources s ON s.candidate_id=tc.candidate_id
      WHERE tc.task_id=$1 AND s.platform=$2 AND s.external_id IS NOT NULL
     UNION
     SELECT jsonb_array_elements_text(r.funnel->'skipped_external_ids')
       FROM scrape_runs r
      WHERE r.task_id=$1 AND r.platform=$2 AND jsonb_typeof(r.funnel->'skipped_external_ids') = 'array'`,
    [taskId, platform],
  );
  return rows.map((r) => String(r.external_id));
}

/** ชื่อและช่องทางติดต่อที่คลังมีอยู่แล้วของเรซูเม่นี้ (ใช้เติมตอนตัดสินว่าจะบันทึกไหม) */
export async function storedIdentityByExternalId(platform, externalId) {
  if (!platform || !externalId) return null;
  const { rows } = await query(
    `SELECT c.first_name, c.last_name, c.full_name, c.phone, c.email
       FROM candidate_sources s JOIN candidates c ON c.id = s.candidate_id
      WHERE s.platform = $1 AND s.external_id = $2
      ORDER BY s.last_seen_at DESC NULLS LAST LIMIT 1`,
    [platform, String(externalId)],
  );
  return rows[0] ?? null;
}

let nameHiddenColumnReady = null;
/**
 * เจ้าของเรซูเม่ซ่อนชื่อบนเว็บ (JobThai "เจ้าของเรซูเม่ปิดข้อมูลนี้") — Jarvis ขึ้น "ผู้สมัครซ่อนชื่อ" แทน "ไม่มีชื่อ"
 * ตั้งเฉพาะแถวที่ยังไม่มีชื่อ (ได้ชื่อจากที่อื่นแล้วไม่ต้องติดป้าย) · คอลัมน์เพิ่มอย่างเดียว (schema-032)
 */
export async function markCandidateNameHidden(client, candidateId) {
  // เช็กก่อนค่อย ALTER — ALTER TABLE ล็อกทั้งตารางแม้คอลัมน์มีอยู่แล้ว (Jarvis อ่านตารางนี้ตลอด)
  nameHiddenColumnReady ??= query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'candidates' AND column_name = 'name_hidden'`,
  )
    .then(({ rows }) => (rows.length ? null : query('ALTER TABLE candidates ADD COLUMN IF NOT EXISTS name_hidden boolean NOT NULL DEFAULT false')))
    .catch((e) => { nameHiddenColumnReady = null; throw e; });
  await nameHiddenColumnReady;
  await client.query(
    `UPDATE candidates SET name_hidden = true WHERE id = $1 AND COALESCE(TRIM(full_name), '') = ''`,
    [candidateId],
  );
}

export async function linkCandidateToTask(client, { taskId, candidateId, sourceId, matchedPosition, qualification = { status: 'qualified', reasons: [], score: 100, evidence: {} } }) {
  if (!taskId || !candidateId) return { isNewForTask: true, becameQualified: true, previousStatus: null };
  const status = ['qualified', 'needs_review', 'rejected'].includes(qualification?.status) ? qualification.status : 'needs_review';
  const inserted = await client.query(
    `INSERT INTO scrape_task_candidates
       (task_id, candidate_id, candidate_source_id, matched_position, qualification_status,
        qualification_reasons, qualification_score, qualification_evidence, evaluated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
     ON CONFLICT (task_id, candidate_id) DO NOTHING
     RETURNING task_id`,
    [taskId, candidateId, sourceId ?? null, matchedPosition ?? null, status,
     stringifyForJsonb(qualification?.reasons ?? []), qualification?.score ?? null,
     stringifyForJsonb(qualification?.evidence ?? {})],
  );
  if (inserted.rowCount > 0) return { isNewForTask: true, becameQualified: status === 'qualified', previousStatus: null };
  const previous = await client.query(
    `SELECT qualification_status FROM scrape_task_candidates WHERE task_id=$1 AND candidate_id=$2 FOR UPDATE`,
    [taskId, candidateId],
  );
  const previousStatus = previous.rows[0]?.qualification_status;
  await client.query(
    `UPDATE scrape_task_candidates SET
       candidate_source_id=$3,
       matched_position=COALESCE($4, matched_position),
       qualification_status=$5,
       qualification_reasons=$6,
       qualification_score=$7,
       qualification_evidence=$8,
       evaluated_at=now(),
       last_matched_at=now()
     WHERE task_id=$1 AND candidate_id=$2`,
    [taskId, candidateId, sourceId ?? null, matchedPosition ?? null, status,
     stringifyForJsonb(qualification?.reasons ?? []), qualification?.score ?? null,
     stringifyForJsonb(qualification?.evidence ?? {})],
  );
  return { isNewForTask: false, becameQualified: previousStatus !== 'qualified' && status === 'qualified', previousStatus };
}

/**
 * ผลลองค้นคำค้นก่อนเปิดโปรไฟล์ (เจ้าของ 16 ธ.ค. 2569 "เอาคำไปค้นหาก่อนว่าคนค้นหาคำนี้เยอะไหม")
 * จำต่อเว็บ·จังหวัด·คำ ใช้ซ้ำได้ในช่วงสั้น ๆ ไม่ต้องค้นคำเดิมทุกงาน · result_count เต็มเพดาน = capped
 */
let termProbeTableReady = false;
async function ensureTermProbeTable() {
  if (termProbeTableReady) return;
  await query(`CREATE TABLE IF NOT EXISTS search_term_probes (
    platform     text NOT NULL,
    location     text NOT NULL DEFAULT '',
    search_term  text NOT NULL,
    result_count integer NOT NULL,
    capped       boolean NOT NULL DEFAULT false,
    probed_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (platform, location, search_term)
  )`);
  termProbeTableReady = true;
}

/** ผลลองค้นที่ยังใหม่ (ไม่เกิน days วัน) ของคำเหล่านี้ → Map(term → { count, capped }) */
export async function recentTermProbes({ platform, location = '', terms = [], days = 14 }) {
  if (!terms.length) return new Map();
  await ensureTermProbeTable();
  const { rows } = await query(
    `SELECT search_term, result_count, capped FROM search_term_probes
      WHERE platform=$1 AND location=$2 AND search_term = ANY($3::text[])
        AND probed_at >= now() - ($4::int * interval '1 day')`,
    [platform, location ?? '', terms, days],
  );
  return new Map(rows.map((r) => [r.search_term, { count: Number(r.result_count), capped: Boolean(r.capped) }]));
}

export async function saveTermProbe({ platform, location = '', term, count, capped = false }) {
  await ensureTermProbeTable();
  await query(
    `INSERT INTO search_term_probes (platform, location, search_term, result_count, capped, probed_at)
     VALUES ($1,$2,$3,$4,$5,now())
     ON CONFLICT (platform, location, search_term) DO UPDATE SET
       result_count=EXCLUDED.result_count, capped=EXCLUDED.capped, probed_at=now()`,
    [platform, location ?? '', term, Math.max(0, Math.round(count)), Boolean(capped)],
  );
}

export async function recommendedSourcingTerms({ jobFamily = '', location = '', platform, limit = 5 }) {
  const { rows } = await query(
    `SELECT search_term, attempt_count, opened_count, qualified_count, confidence,
            qualified_count::float / NULLIF(opened_count, 0) AS qualified_yield
       FROM resume_sourcing_patterns
      WHERE job_family=$1 AND platform=$2
        AND (location=$3 OR location='')
        AND confidence IN ('candidate_pattern','recommended_pattern')
        AND last_observed_at >= now() - interval '90 days'
      ORDER BY qualified_yield DESC NULLS LAST, qualified_count DESC, last_observed_at DESC
      LIMIT $4`,
    [jobFamily, platform, location ?? '', limit],
  );
  return rows;
}

export async function recordResumeSearchAttempt(attempt) {
  const a = {
    taskId: attempt.taskId ?? null, runId: attempt.runId ?? null, connectorId: attempt.connectorId ?? null,
    platform: String(attempt.platform || ''), jobFamily: String(attempt.jobFamily || ''), location: String(attempt.location || ''),
    searchTerm: String(attempt.searchTerm || ''), searchTier: String(attempt.searchTier || 'direct'),
    found: attempt.found ?? 0, opened: attempt.opened ?? 0, unique: attempt.unique ?? 0,
    qualified: attempt.qualified ?? 0, needsReview: attempt.needsReview ?? 0, rejected: attempt.rejected ?? 0,
    duplicate: attempt.duplicate ?? 0, quotaUsed: attempt.quotaUsed ?? attempt.opened ?? 0,
    durationSeconds: attempt.durationSeconds ?? 0, reasonCounts: attempt.reasonCounts ?? {},
    // ตัวกรองที่เว็บรับ/ไม่รับในรอบนี้ (เช่น JobBKK Normal Search applied/skipped + ชิปที่เห็น) — schema-030
    searchMetadata: attempt.searchMetadata && typeof attempt.searchMetadata === 'object' ? attempt.searchMetadata : {},
  };
  await query(`ALTER TABLE resume_search_attempts ADD COLUMN IF NOT EXISTS search_metadata jsonb NOT NULL DEFAULT '{}'::jsonb`);
  const inserted = await query(
    `INSERT INTO resume_search_attempts
       (task_id, run_id, connector_id, platform, job_family, location, search_term, search_tier,
        found_count, opened_count, unique_count, qualified_count, needs_review_count, rejected_count,
        duplicate_count, quota_used, duration_seconds, reason_counts, search_metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     ON CONFLICT (run_id) DO NOTHING`,
    [a.taskId, a.runId, a.connectorId, a.platform, a.jobFamily, a.location, a.searchTerm, a.searchTier,
     a.found, a.opened, a.unique, a.qualified, a.needsReview, a.rejected, a.duplicate,
     a.quotaUsed, a.durationSeconds, a.reasonCounts, a.searchMetadata],
  );
  if (inserted.rowCount === 0 || !a.searchTerm || !a.platform) return;
  await query(
    `INSERT INTO resume_sourcing_patterns
       (job_family, location, platform, search_term, attempt_count, opened_count, unique_count,
        qualified_count, needs_review_count, rejected_count, quota_used, confidence, last_observed_at)
     VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,'observation',now())
     ON CONFLICT (job_family, location, platform, search_term) DO UPDATE SET
       attempt_count=resume_sourcing_patterns.attempt_count+1,
       opened_count=resume_sourcing_patterns.opened_count+EXCLUDED.opened_count,
       unique_count=resume_sourcing_patterns.unique_count+EXCLUDED.unique_count,
       qualified_count=resume_sourcing_patterns.qualified_count+EXCLUDED.qualified_count,
       needs_review_count=resume_sourcing_patterns.needs_review_count+EXCLUDED.needs_review_count,
       rejected_count=resume_sourcing_patterns.rejected_count+EXCLUDED.rejected_count,
       quota_used=resume_sourcing_patterns.quota_used+EXCLUDED.quota_used,
       confidence=CASE
         WHEN resume_sourcing_patterns.attempt_count+1 >= 6 AND resume_sourcing_patterns.opened_count+EXCLUDED.opened_count >= 40 THEN 'recommended_pattern'
         WHEN resume_sourcing_patterns.attempt_count+1 >= 3 AND resume_sourcing_patterns.opened_count+EXCLUDED.opened_count >= 20 THEN 'candidate_pattern'
         ELSE 'observation' END,
       last_observed_at=now()`,
    [a.jobFamily, a.location, a.platform, a.searchTerm, a.opened, a.unique, a.qualified, a.needsReview, a.rejected, a.quotaUsed],
  );
}

// ---------------------------------------------------------------------------
// Job-family AI cache — avoid re-calling the model for the same position
// ---------------------------------------------------------------------------
export async function getCachedFamilyPlan(positionNorm, platform = '') {
  const { rows } = await query(
    `SELECT plan FROM job_family_cache WHERE position_norm=$1 AND platform=$2`,
    [positionNorm, platform],
  );
  return rows[0]?.plan ?? null;
}
export async function saveCachedFamilyPlan(positionNorm, platform, plan) {
  await query(
    `INSERT INTO job_family_cache (position_norm, platform, plan) VALUES ($1,$2,$3)
       ON CONFLICT (position_norm, platform) DO UPDATE SET plan=EXCLUDED.plan, created_at=now()`,
    [positionNorm, platform ?? '', plan],
  );
}

// ---------------------------------------------------------------------------
// Asset AI-extraction (Ollama)
// ---------------------------------------------------------------------------
export async function listPendingExtractions(limit = 10) {
  const { rows } = await query(
    `SELECT id, candidate_id, file_type, mime FROM candidate_assets
      WHERE kind='attachment' AND extract_status='pending' AND content IS NOT NULL
      ORDER BY created_at LIMIT $1`,
    [limit],
  );
  return rows;
}
export async function getAssetContent(id) {
  const { rows } = await query('SELECT content, file_type FROM candidate_assets WHERE id=$1', [id]);
  return rows[0] ?? null;
}
export async function saveExtraction(id, { text, structured, status }) {
  await query(
    `UPDATE candidate_assets SET extracted_text=$2, extracted=$3, extract_status=$4, extracted_at=now() WHERE id=$1`,
    [id, text ?? null, structured ? JSON.stringify(structured) : null, status],
  );
}

/** Pending attachment extractions for candidates touched by ONE run (for the per-task OCR phase). */
export async function pendingExtractionsForRun(runId) {
  const { rows } = await query(
    `SELECT DISTINCT a.id, a.file_type FROM candidate_assets a
       JOIN candidate_sources s ON s.id = a.candidate_source_id
      WHERE s.run_id = $1 AND a.kind='attachment' AND a.extract_status='pending' AND a.content IS NOT NULL
      ORDER BY a.id`,
    [runId],
  );
  return rows;
}

/** Same as pendingExtractionsForRun but across many runs (adjacent-position expansion). */
export async function pendingExtractionsForRuns(runIds) {
  if (!runIds?.length) return [];
  const { rows } = await query(
    `SELECT DISTINCT a.id, a.file_type FROM candidate_assets a
       JOIN candidate_sources s ON s.id = a.candidate_source_id
      WHERE s.run_id = ANY($1::uuid[]) AND a.kind='attachment' AND a.extract_status='pending' AND a.content IS NOT NULL
      ORDER BY a.id`,
    [runIds],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Enrich: fill missing candidate contacts from OCR'd attachment text
// ---------------------------------------------------------------------------
/** Candidates found/updated by ONE run, with their current contact fields. */
export async function candidatesForRun(runId) {
  const { rows } = await query(
    `SELECT DISTINCT c.id, c.email, c.phone, c.line_id
       FROM candidates c JOIN candidate_sources s ON s.candidate_id = c.id
      WHERE s.run_id = $1`,
    [runId],
  );
  return rows;
}

/** Same as candidatesForRun but across many runs (adjacent-position expansion). */
/**
 * ไฟล์แนบที่ยังรออ่าน (pending) รวมที่เคยล้มเพราะเซิร์ฟเวอร์ AI/ตัวแปลง PDF ใช้ไม่ได้ (ไม่ใช่ไฟล์เสีย)
 * เว้นไฟล์ที่เพิ่งเก็บใน 1 ชม. — งาน Scrap รอบนั้นอ่านเองอยู่แล้ว
 */
export const OCR_RETRYABLE_ERRORS = ['error:ollama HTTP 404', 'error:spawn pdftoppm ENOENT'];
export async function listOcrBacklog(limit, { includePdf = true } = {}) {
  const { rows } = await query(
    `SELECT a.id, a.file_type, a.candidate_id FROM candidate_assets a
      WHERE a.kind = 'attachment' AND a.content IS NOT NULL
        AND (a.extract_status = 'pending' OR a.extract_status = ANY($2::text[]))
        AND ($3::boolean OR lower(COALESCE(a.file_type, '')) <> 'pdf')
        AND a.created_at < now() - interval '1 hour'
      ORDER BY a.extracted_at NULLS FIRST, a.id
      LIMIT $1`,
    [limit, OCR_RETRYABLE_ERRORS, includePdf],
  );
  return rows;
}

export async function candidatesByIds(ids) {
  if (!ids?.length) return [];
  return candidatesWhere('c.id = ANY($1::uuid[])', [ids]);
}

export async function candidatesForRuns(runIds) {
  if (!runIds?.length) return [];
  return candidatesWhere('s.run_id = ANY($1::uuid[])', [runIds]);
}

async function candidatesWhere(where, params) {
  const { rows } = await query(
    `SELECT DISTINCT ON (c.id)
            c.id, c.email, c.phone, c.line_id, c.gender, c.age, c.address, c.province,
            c.desired_positions, c.expected_salary, c.education, c.work_experience,
            c.full_name, c.prefix, c.first_name, c.last_name, c.birth_date,
            c.nationality, c.religion, c.height, c.weight, c.marital_status,
            c.military_status, c.vehicle, c.driving_license, c.driving_ability,
            c.desired_work_area, c.job_type, c.available_start, c.intro,
            c.hard_skills, c.soft_skills, c.language_skills,
            s.raw_text
       FROM candidates c
       JOIN candidate_sources s ON s.candidate_id = c.id
      WHERE ${where}
      ORDER BY c.id, s.last_seen_at DESC NULLS LAST`,
    params,
  );
  return rows;
}

/**
 * Patch blank candidate fields from a repaired parse — never invents, never
 * overwrites non-empty text. Also replaces year-only work/education stubs.
 */
export async function patchCandidateFromParsed(id, parsed) {
  // ข้อความหน้าเรซูเม่ที่ไม่เปิดเบอร์มีเบอร์ call center ของเว็บ — ห้ามเติมเป็นเบอร์ผู้สมัคร (24 พ.ย. 2569)
  parsed = await dropUnstorablePhone(query, id, parsed, SHARED_PHONE_MIN);
  // อีเมลตัวอย่างของเว็บ (@example.com) ห้ามเติมเป็นอีเมลผู้สมัคร (25 พ.ย. 2569)
  parsed = dropUnstorableEmail(parsed);
  const sets = [];
  const params = [id];
  for (const col of TEXT_COLS) {
    const value = col === 'full_name' ? (parsed.name ?? parsed.full_name ?? '') : (parsed[col] ?? '');
    params.push(String(value ?? ''));
    sets.push(`${col} = COALESCE(NULLIF($${params.length}, ''), ${col})`);
  }
  for (const col of JSON_COLS) {
    params.push(stringifyForJsonb(parsed[col]));
    const i = params.length;
    if (col === 'work_experience') {
      sets.push(`${col} = CASE
        WHEN $${i}::jsonb = '[]'::jsonb THEN ${col}
        WHEN COALESCE(jsonb_array_length(${col}), 0) = 0 THEN $${i}::jsonb
        WHEN NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(${col}, '[]'::jsonb)) e
           WHERE NULLIF(trim(e->>'company'), '') IS NOT NULL
              OR NULLIF(trim(e->>'position'), '') IS NOT NULL
        ) THEN $${i}::jsonb
        ELSE ${col}
      END`);
    } else if (col === 'education') {
      sets.push(`${col} = CASE
        WHEN $${i}::jsonb = '[]'::jsonb THEN ${col}
        WHEN COALESCE(jsonb_array_length(${col}), 0) = 0 THEN $${i}::jsonb
        WHEN NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(${col}, '[]'::jsonb)) e
           WHERE NULLIF(trim(e->>'institution'), '') IS NOT NULL
              OR NULLIF(trim(e->>'degree'), '') IS NOT NULL
              OR NULLIF(trim(e->>'major'), '') IS NOT NULL
        ) THEN $${i}::jsonb
        ELSE ${col}
      END`);
    } else {
      sets.push(`${col} = CASE WHEN $${i}::jsonb <> '[]'::jsonb AND COALESCE(jsonb_array_length(${col}), 0) = 0 THEN $${i}::jsonb ELSE ${col} END`);
    }
  }
  const phoneNorm = String(parsed.phone ?? '').replace(/\D/g, '');
  const emailNorm = validEmail(parsed.email);
  params.push(phoneNorm);
  sets.push(`phone_norm = COALESCE(NULLIF($${params.length}, ''), phone_norm)`);
  params.push(emailNorm);
  sets.push(`email_norm = COALESCE(NULLIF($${params.length}, ''), email_norm)`);
  sets.push('last_updated_at = now()');
  await query(`UPDATE candidates SET ${sets.join(', ')} WHERE id = $1`, params);
  return true;
}

/** Concatenated successful OCR text across a candidate's attachments. */
export async function extractedTextForCandidate(candidateId) {
  const { rows } = await query(
    `SELECT string_agg(extracted_text, E'\n') AS txt FROM candidate_assets
      WHERE candidate_id=$1 AND extract_status='success' AND extracted_text IS NOT NULL`,
    [candidateId],
  );
  return rows[0]?.txt ?? '';
}

/** Fill ONLY missing contact fields (never overwrite existing scraped values). */
export async function fillCandidateContacts(id, { email, phone, line_id }) {
  ({ phone } = await dropUnstorablePhone(query, id, { phone }, SHARED_PHONE_MIN));
  ({ email } = dropUnstorableEmail({ email }));
  const sets = [];
  const params = [id];
  const add = (col, val, norm) => {
    if (!val) return;
    params.push(val);
    sets.push(`${col} = COALESCE(NULLIF(${col}, ''), $${params.length})`);
    if (norm) {
      params.push(norm);
      sets.push(`${col}_norm = COALESCE(NULLIF(${col}_norm, ''), $${params.length})`);
    }
  };
  add('email', email, email ? String(email).toLowerCase() : '');
  add('phone', phone, phone ? String(phone).replace(/\D/g, '') : '');
  add('line_id', line_id);
  if (!sets.length) return false;
  await query(
    `UPDATE candidates SET ${sets.join(', ')}, last_updated_at=now() WHERE id=$1`,
    params,
  );
  return true;
}

// ---------------------------------------------------------------------------
// Scrape runs
// ---------------------------------------------------------------------------
/**
 * คำค้นมาแรงของ Job Family จากตาราง job_trends (schema-012, อัปเดตโดย seo-update)
 * ใช้เติมท้ายชุดคำค้นโหมดเนื้องาน — การันตีว่ามีคำสามัญ volume สูงเสมอ ไม่พึ่งดวงโมเดล.
 * fail-soft: ตารางไม่มี/ว่าง = [] (งานหลักเดินต่อ)
 */
/**
 * เทรนด์ที่กำลังมา (content_trends, schema-016) ที่คนเปิด active ไว้ —
 * worker เอาไปใส่ตอนคิดแคปชัน/รูป เพื่อเกาะเทรนด์ (ไอติมอัลตร้าสมูท ฯลฯ)
 * fail-soft: ตารางยังไม่ migrate/ว่าง = [] (draft เดินต่อได้)
 */
export async function activeContentTrends(limit = 8) {
  try {
    const { rows } = await query(
      `SELECT label, note, for_caption, for_image
         FROM content_trends WHERE active = true
        ORDER BY updated_at DESC LIMIT $1`,
      [limit],
    );
    return rows;
  } catch {
    return [];
  }
}

export async function topTrendKeywords(family, limit = 4) {
  if (!family) return [];
  try {
    const { rows } = await query(
      `SELECT keyword FROM job_trends WHERE family = $1 ORDER BY volume DESC, captured_at DESC LIMIT $2`,
      [family, limit],
    );
    return rows.map((r) => r.keyword);
  } catch {
    return [];
  }
}

export async function startRun(connectorId, platform, criteria, taskId = null) {
  const { rows } = await query(
    `INSERT INTO scrape_runs (connector_id, platform, criteria, task_id) VALUES ($1,$2,$3,$4) RETURNING id`,
    [connectorId, platform, criteria, taskId],
  );
  return rows[0].id;
}

/** Keep the run alive independently of UI progress so stale recovery is accurate. */
export async function touchRun(runId) {
  await query(`UPDATE scrape_runs SET heartbeat_at=now() WHERE id=$1 AND status='running'`, [runId]);
}

export async function finishRun(runId, { status, requested, found, newCount, updatedCount, failed, error, opened = 0, qualified = 0, needsReview = 0, rejected = 0, duplicate = 0, reasonCounts = {}, skippedExternalIds = [] }) {
  await query(
    `UPDATE scrape_runs SET status=$2, requested=$3, found=$4, new_count=$5, updated_count=$6,
       failed=$7, error=$8, opened_count=$9, qualified_count=$10, needs_review_count=$11,
       rejected_count=$12, duplicate_count=$13, reason_counts=$14,
       funnel = CASE WHEN jsonb_array_length($15::jsonb) > 0
                     THEN COALESCE(funnel, '{}'::jsonb) || jsonb_build_object('skipped_external_ids', $15::jsonb)
                     ELSE funnel END,
       finished_at=now() WHERE id=$1`,
    [runId, status, requested, found, newCount, updatedCount, failed, error ?? null,
     opened, qualified, needsReview, rejected, duplicate, reasonCounts, JSON.stringify([...skippedExternalIds].map(String))],
  );
}

// ---------------------------------------------------------------------------
// Candidates — dedupe + upsert
// ---------------------------------------------------------------------------
const TEXT_COLS = [
  'prefix', 'first_name', 'last_name', 'full_name', 'phone', 'email', 'line_id', 'facebook',
  'gender', 'age', 'birth_date', 'nationality', 'religion', 'height', 'weight', 'marital_status',
  'military_status', 'vehicle', 'driving_license', 'driving_ability', 'address', 'province', 'intro',
  'desired_positions', 'desired_work_area', 'job_type', 'expected_salary', 'available_start',
];
const JSON_COLS = ['education', 'work_experience', 'hard_skills', 'soft_skills', 'language_skills'];

/** PostgreSQL jsonb cannot store the Unicode NUL escape (\\u0000). */
export function stringifyForJsonb(value) {
  return JSON.stringify(value ?? [], (_key, current) => (
    typeof current === 'string' ? current.replace(/\u0000/g, '') : current
  ));
}

function validEmail(v) {
  const e = String(v ?? '').trim().toLowerCase();
  // อีเมลตัวอย่างที่เว็บใส่แทนตอนปิดข้อมูลติดต่อ ไม่ใช่ของผู้สมัคร
  if (isPlaceholderEmail(e)) return '';
  return /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(e) ? e : '';
}

/** เบอร์ที่มีผู้สมัครคนละคนใช้ตั้งแต่จำนวนนี้ขึ้นไป = เบอร์กลาง (call center) ไม่ใช่ของผู้สมัคร */
export const SHARED_PHONE_MIN = 5;

/**
 * คีย์บอกว่าเป็นคนเดียวกัน: เบอร์ → อีเมล → ชื่อ+วันเกิด (ต้องมีทั้งคู่)
 * ไม่มีอะไรเลย = คีย์ของเรซูเม่นั้นเอง ห้ามใช้ "name::" ร่วมกัน (เคยรวมเรซูเม่คนละคน 686 ใบเป็นแถวเดียว)
 */
/**
 * เบอร์ที่ใช้บอกว่าเป็นคนเดียวกันได้ = เบอร์มือถือไทยเท่านั้น (06/08/09 + 8 หลัก หรือขึ้นต้น 66)
 * เบอร์บ้าน/สำนักงาน (02…) ใช้รวมคนไม่ได้: 30 ต.ค.–20 พ.ย. 2569 เบอร์ call center ของ JobThai 02-480-9999
 * ทำให้โปรไฟล์ JobThai 824 ใบถูกรวมเป็นผู้สมัครคนเดียว (กติกา "เบอร์กลาง ≥ 5 คน" ไม่ทำงานเพราะรวมแล้วเหลือแถวเดียว)
 */
export const isMergeablePhone = (phoneNorm) => /^(?:0|66)[689]\d{8}$/.test(String(phoneNorm || ''));

const nameKey = (v) => String(v ?? '').toLowerCase().replace(/^(นาย|นางสาว|นาง|น\.ส\.|mr\.?|mrs\.?|ms\.?|miss)\s*/i, '').replace(/[^\p{L}\p{N}]/gu, '');

/** ชื่อสองชื่อ "ต่างคนชัดเจน": มีครบทั้งคู่ และไม่มีอันไหนเป็นส่วนของอีกอัน (เผื่อมี/ไม่มีนามสกุล) */
export function namesClearlyDiffer(a, b) {
  const x = nameKey(a);
  const y = nameKey(b);
  if (x.length < 3 || y.length < 3) return false;
  return !(x === y || x.includes(y) || y.includes(x));
}

export function candidateDedupeKey({ phoneNorm, emailNorm, name, birthDate, source }) {
  if (isMergeablePhone(phoneNorm)) return `phone:${phoneNorm}`;
  if (emailNorm) return `email:${emailNorm}`;
  const n = String(name ?? '').trim();
  const b = String(birthDate ?? '').trim();
  if (n && b) return `name:${n}:${b}`;
  if (source?.platform && source?.externalId) return `src:${source.platform}:${source.externalId}`;
  return `none:${randomUUID()}`;
}

function buildRow(parsed, source) {
  if (isSitePhone(parsed?.phone)) parsed = { ...parsed, phone: '' };
  parsed = dropUnstorableEmail(parsed);
  const phoneNorm = String(parsed.phone ?? '').replace(/\D/g, '');
  const emailNorm = validEmail(parsed.email);
  const dedupeKey = candidateDedupeKey({ phoneNorm, emailNorm, name: parsed.name, birthDate: parsed.birth_date, source });
  const text = {};
  for (const c of TEXT_COLS) text[c] = c === 'full_name' ? (parsed.name ?? '') : (parsed[c] ?? '');
  const json = {};
  for (const c of JSON_COLS) json[c] = stringifyForJsonb(parsed[c]);
  return { phoneNorm, emailNorm, dedupeKey, text, json };
}

/**
 * Upsert a candidate with cross-platform dedupe.
 * Matches existing by phone_norm → email_norm → dedupe_key, else inserts.
 * On match: fills blank text fields and refreshes non-empty arrays.
 * Returns { id, isNew }.
 */
export async function upsertCandidate(client, parsed, source = null) {
  const q = client.query.bind(client);
  let row = buildRow(parsed, source);
  // เบอร์กลางที่หลายคนใช้ (เช่น call center ของเว็บ) ไม่ใช่ของผู้สมัคร — ไม่เก็บ และไม่ใช้รวมคน
  if (row.phoneNorm.length >= 9) {
    const shared = await q(
      `SELECT count(*)::int AS n FROM candidates WHERE length(phone_norm) >= 9 AND right(phone_norm, 9) = right($1, 9)`,
      [row.phoneNorm],
    );
    if ((shared.rows[0]?.n ?? 0) >= SHARED_PHONE_MIN) row = buildRow({ ...parsed, phone: '' }, source);
  }
  let { phoneNorm, emailNorm, dedupeKey, text, json } = row;
  // เบอร์ที่ไม่ใช่มือถือ ไม่ใช้หาคนเดิม (ยังเก็บไว้แสดง)
  const matchPhone = isMergeablePhone(phoneNorm) ? phoneNorm : '';

  // เบอร์เดียวกันที่เขียนต่างกัน (0812345678 / 66812345678) ให้ถือเป็นคนเดียวกัน: เทียบ 9 หลักท้าย
  // เรียงให้แถวที่เบอร์ตรงเป๊ะมาก่อน แล้วค่อยเบอร์ 9 หลักท้าย แล้วอีเมล
  const findExisting = (phone, email, key) => q(
    `SELECT id, full_name FROM candidates
      WHERE ($1 <> '' AND phone_norm = $1)
         OR (length($1) >= 9 AND length(phone_norm) >= 9 AND right(phone_norm, 9) = right($1, 9))
         OR ($2 <> '' AND email_norm = $2)
         OR dedupe_key = $3
      ORDER BY (phone_norm = $1) DESC, (length($1) >= 9 AND right(COALESCE(phone_norm, ''), 9) = right($1, 9)) DESC
      LIMIT 1`,
    [phone, email, key],
  );
  let found = await findExisting(matchPhone, emailNorm, dedupeKey);

  // กันรวมคนละคน: คนเดิมมีโปรไฟล์อื่นบนเว็บเดียวกันอยู่แล้ว และชื่อต่างกันชัดเจน = เบอร์/อีเมลนี้ใช้ร่วมกัน ไม่ใช่คนเดียวกัน
  // → ไม่รวม ไม่เก็บเบอร์/อีเมลนั้นกับคนใหม่ (คนใหม่ได้คีย์ของโปรไฟล์ตัวเอง)
  if (found.rows[0] && source?.platform && source?.externalId && namesClearlyDiffer(found.rows[0].full_name, parsed.name)) {
    const other = await q(
      `SELECT 1 FROM candidate_sources WHERE candidate_id = $1 AND platform = $2 AND external_id IS DISTINCT FROM $3 LIMIT 1`,
      [found.rows[0].id, source.platform, String(source.externalId)],
    );
    if (other.rows[0]) {
      row = buildRow({ ...parsed, phone: '', email: '' }, source);
      ({ phoneNorm, emailNorm, dedupeKey, text, json } = row);
      found = await findExisting('', '', dedupeKey);
    }
  }

  if (found.rows[0]) {
    const id = found.rows[0].id;
    const sets = [];
    const params = [id];
    for (const c of TEXT_COLS) {
      params.push(text[c]);
      sets.push(`${c} = COALESCE(NULLIF($${params.length}, ''), ${c})`);
    }
    for (const c of JSON_COLS) {
      params.push(json[c]);
      sets.push(`${c} = CASE WHEN $${params.length}::jsonb <> '[]'::jsonb THEN $${params.length}::jsonb ELSE ${c} END`);
    }
    params.push(phoneNorm); sets.push(`phone_norm = COALESCE(NULLIF($${params.length}, ''), phone_norm)`);
    params.push(emailNorm); sets.push(`email_norm = COALESCE(NULLIF($${params.length}, ''), email_norm)`);
    sets.push('last_updated_at = now()');
    await q(`UPDATE candidates SET ${sets.join(', ')} WHERE id = $1`, params);
    return { id, isNew: false };
  }

  const cols = ['dedupe_key', 'phone_norm', 'email_norm', ...TEXT_COLS, ...JSON_COLS];
  const vals = [dedupeKey, phoneNorm, emailNorm, ...TEXT_COLS.map((c) => text[c]), ...JSON_COLS.map((c) => json[c])];
  const placeholders = cols.map((c, i) => (JSON_COLS.includes(c) ? `$${i + 1}::jsonb` : `$${i + 1}`));
  const ins = await q(
    `INSERT INTO candidates (${cols.join(',')}) VALUES (${placeholders.join(',')})
     ON CONFLICT (dedupe_key) DO UPDATE SET last_updated_at = now() RETURNING id`,
    vals,
  );
  return { id: ins.rows[0].id, isNew: true };
}

/** Upsert the provenance "tag" for where this candidate was found. */
export async function upsertSource(client, candidateId, { platform, connectorId, externalId, sourceUrl, runId, parseStatus, rawText, searchRank }) {
  const { rows } = await client.query(
    `INSERT INTO candidate_sources (candidate_id, platform, connector_id, external_id, source_url, run_id, parse_status, raw_text, search_rank)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (platform, external_id) DO UPDATE
       SET candidate_id = EXCLUDED.candidate_id, connector_id = EXCLUDED.connector_id,
           source_url = EXCLUDED.source_url, run_id = EXCLUDED.run_id,
           parse_status = EXCLUDED.parse_status, raw_text = EXCLUDED.raw_text,
           search_rank = EXCLUDED.search_rank, last_seen_at = now()
     RETURNING id`,
    [candidateId, platform, connectorId ?? null, externalId ?? null, sourceUrl ?? null, runId ?? null, parseStatus ?? null, rawText ?? null, Number(searchRank) || null],
  );
  return rows[0].id;
}

/** Save one asset (profile/attachment) as bytea, deduped by sha256 per candidate. */
export async function saveAsset(client, candidateId, sourceId, asset) {
  await client.query(
    `INSERT INTO candidate_assets
       (candidate_id, candidate_source_id, kind, title, source_url, file_type, mime, byte_size, sha256, storage_kind, content, download_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'db',$10,$11)
     ON CONFLICT (candidate_id, sha256) DO UPDATE
       SET candidate_source_id = EXCLUDED.candidate_source_id, title = EXCLUDED.title,
           download_status = EXCLUDED.download_status,
           source_url = COALESCE(EXCLUDED.source_url, candidate_assets.source_url)`,
    [
      candidateId, sourceId ?? null, asset.kind, asset.title ?? null, asset.source_url ?? null,
      asset.file_type ?? null, asset.mime ?? null, asset.byte_size ?? null, asset.sha256 ?? null,
      asset.content ?? null, asset.download_status ?? 'pending',
    ],
  );
  // One current face per candidate: keep only this successful profile active.
  // Older faces stay in DB (OCR/history) but UI must not pick them.
  if (asset.kind === 'profile' && asset.download_status === 'success' && asset.sha256) {
    await client.query(
      `UPDATE candidate_assets
          SET download_status = 'superseded'
        WHERE candidate_id = $1
          AND kind = 'profile'
          AND download_status = 'success'
          AND sha256 IS DISTINCT FROM $2`,
      [candidateId, asset.sha256],
    );
  }
}

/**
 * Keep only the newest successful profile photo active per candidate.
 * Safe cleanup for rows that accumulated multiple faces from merges/rescrapes.
 */
export async function supersedeStaleProfilePhotos(client, { limit = 5000 } = {}) {
  const { rowCount } = await client.query(
    `WITH ranked AS (
       SELECT id, candidate_id,
              row_number() OVER (
                PARTITION BY candidate_id
                ORDER BY created_at DESC NULLS LAST, id DESC
              ) AS rn
         FROM candidate_assets
        WHERE kind = 'profile'
          AND download_status = 'success'
          AND content IS NOT NULL
     ),
     stale AS (
       SELECT id FROM ranked WHERE rn > 1 LIMIT $1
     )
     UPDATE candidate_assets a
        SET download_status = 'superseded'
       FROM stale
      WHERE a.id = stale.id`,
    [Math.min(Math.max(Number(limit) || 5000, 1), 20000)],
  );
  return { superseded: rowCount || 0 };
}

// ---------------------------------------------------------------------------
// Read queries (for the control API)
// ---------------------------------------------------------------------------
export async function listCandidates({ limit = 50, offset = 0, platform } = {}) {
  const params = [];
  let join = '';
  let where = '';
  if (platform) {
    params.push(platform);
    join = 'JOIN candidate_sources s ON s.candidate_id = c.id';
    where = `WHERE s.platform = $${params.length}`;
  }
  params.push(Math.min(200, limit));
  params.push(offset);
  const { rows } = await query(
    `SELECT DISTINCT c.id, c.full_name, c.phone, c.email, c.province, c.expected_salary,
            c.last_updated_at
       FROM candidates c ${join} ${where}
      ORDER BY c.last_updated_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return rows;
}

export async function getCandidateDetail(id) {
  const cand = (await query('SELECT * FROM candidates WHERE id = $1', [id])).rows[0];
  if (!cand) return null;
  const sources = (await query('SELECT platform, connector_id, external_id, source_url, parse_status, first_seen_at, last_seen_at FROM candidate_sources WHERE candidate_id = $1', [id])).rows;
  const assets = (await query('SELECT id, kind, title, file_type, mime, byte_size, download_status FROM candidate_assets WHERE candidate_id = $1', [id])).rows;
  return { ...cand, sources, assets };
}

export async function getAsset(id) {
  const { rows } = await query('SELECT title, file_type, mime, content FROM candidate_assets WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export async function recordScrapeFailureLesson({
  key, category, lesson, prevention, signature = '', taskId = null, runId = null, platform = '', evidence = {},
}) {
  if (!key) return;
  await query(
    `INSERT INTO scrape_failure_lessons
       (lesson_key, category, lesson, prevention, last_error_signature, last_task_id, last_run_id, last_platform, evidence)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (lesson_key) DO UPDATE SET
       category=EXCLUDED.category,
       lesson=EXCLUDED.lesson,
       prevention=EXCLUDED.prevention,
       last_error_signature=EXCLUDED.last_error_signature,
       last_task_id=EXCLUDED.last_task_id,
       last_run_id=EXCLUDED.last_run_id,
       last_platform=EXCLUDED.last_platform,
       occurrence_count=scrape_failure_lessons.occurrence_count + 1,
       evidence=EXCLUDED.evidence,
       updated_at=now()`,
    [key, category, lesson, prevention, String(signature || '').slice(0, 240), taskId, runId, platform, JSON.stringify(evidence || {})],
  );
}

export async function listScrapeFailureLessons() {
  const { rows } = await query(
    `SELECT lesson_key, category, lesson, prevention, occurrence_count, last_platform, updated_at
       FROM scrape_failure_lessons
      ORDER BY occurrence_count DESC, updated_at DESC`,
  );
  return rows;
}

/** Search terms that opened many resumes and qualified none — skip on expansion only. */
export async function listZeroYieldSearchTerms({ jobFamily = '', platform, location = '' }) {
  if (!jobFamily || !platform) return [];
  const { rows } = await query(
    `SELECT search_term
       FROM resume_sourcing_patterns
      WHERE job_family=$1 AND platform=$2
        AND (location=$3 OR location='')
        AND opened_count >= 20 AND qualified_count = 0
      ORDER BY opened_count DESC, last_observed_at DESC`,
    [jobFamily, platform, location ?? ''],
  );
  return rows.map((row) => String(row.search_term || '').trim()).filter(Boolean);
}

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

function isMissingRelation(error) {
  return error?.code === '42P01' || /does not exist/i.test(String(error?.message || ''));
}

async function ensurePosterLayoutStandardsTable() {
  await query(POSTER_STANDARD_TABLE_SQL);
}

export async function getPosterLayoutStandard(templateId = POSTER_TEMPLATE_ID) {
  const read = async () => {
    const { rows } = await query(
      `SELECT template_id, template_version, layout, extras, image_side, logo_variant, updated_at, updated_by
         FROM poster_layout_standards WHERE template_id = $1`,
      [templateId],
    );
    const row = rows[0];
    if (!row) return null;
    return normalizePosterStandard({
      templateId: row.template_id,
      templateVersion: row.template_version,
      layout: row.layout,
      extras: row.extras,
      imageSide: row.image_side,
      logoVariant: row.logo_variant,
    });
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

export { withTransaction };
