/**
 * งาน Scrap ที่ค้นจบ → ใบใน Jarvis ปิดเองตามผลจริง ไม่ต้องมีคนกดตรวจรับ (เจ้าของ 17 พ.ย. 2569)
 * เดิมรอคนกด "ยืนยันข้อมูลผู้สมัคร" ไม่มีใครกด ใบค้าง "กำลังทำ" (LAO6911016 ได้ 24 คนตั้งแต่ 13 พ.ย.)
 * เจ้าของ "แสดงตามจริง เสร็จ เจอบางส่วน ไม่สำเร็จ" — Jarvis มีแค่ completed/rejected (CHECK ใน jarvis_rm)
 * จึงบอกระดับผลด้วยคำนำหน้าใน notes ("ได้ครบ: " / "เจอบางส่วน: " / "ตีกลับ: ") ให้ Jarvis แยกป้ายเอง
 * เปลี่ยนเฉพาะใบ Scrap ที่ Jarvis ยัง in_progress · สั่งใหม่ งานกลับเป็น idle/queued ก่อน ใบใหม่จึงไม่ถูกปิดด้วยผลรอบเก่า
 * นับเฉพาะคนที่เจอหลังกดสั่งแถวนั้น (first_matched_at >= r.created_at) — งานหนึ่งต่อเลขใบขอ คนของรอบก่อนยังผูกอยู่
 * เจ้าของ 8 ธ.ค. 2569: LAM6911003/004 สั่งใหม่ 6 รอบ ขึ้น "ได้ครบ 20/20" แต่ไม่มีชื่อเลย (นับคน 20 คนของ 30 พ.ย. ซ้ำ)
 * นิยามเดียวกับ countTaskCandidates(taskId, since) ฝั่งเครื่องค้น และกับรายชื่อตามรอบที่ Jarvis แสดง
 */
/**
 * เป้าของรอบ = จำนวนที่คนสั่งใส่ในใบรอบนั้น (scrape_target ก่อน ไม่มีใช้ qty) · ไม่มีทั้งคู่ = เป้าของงานค้นหา
 * เจ้าของ 15 ธ.ค. 2569: งานค้นหามีงานเดียวต่อเลขใบขอ เป้าของงานเป็นของรอบล่าสุด ตัวเทียบผลเอาเลขนั้นไปให้คะแนนทุกรอบ
 * LAO6909016 สั่ง 13 ได้ 13 (14 ธ.ค.) ถูกเขียนทับเป็น "เจอบางส่วน 13/15" หลังวันรุ่งขึ้นสั่งใหม่ 15
 * นิยามเดียวกับ snapshotTarget() ใน web/lib/repo.ts
 */
export const ROUND_TARGET_SQL = (snap) => `COALESCE(
           CASE WHEN (${snap}->>'scrape_target') ~ '^[0-9]+$' AND (${snap}->>'scrape_target')::int > 0 THEN (${snap}->>'scrape_target')::int END,
           CASE WHEN (${snap}->>'qty') ~ '^[0-9]+$' AND (${snap}->>'qty')::int > 0 THEN (${snap}->>'qty')::int END)`;

/**
 * ผ่านเกณฑ์รวมทุกรอบของเลขใบนี้ จนจบรอบที่ดูอยู่ (คนที่เจอหลังกดสั่งรอบถัดไปไม่นับ) · ${nextAt} = เวลาสั่งรอบถัดไป (null = รอบล่าสุด)
 * ใช้ตัดสิน "ได้ครบ" ในตัวเทียบรอบ และโชว์ยอดรวมในหน้าคำสั่งงาน — ที่เดียว ห้ามเขียนซ้ำ (เจ้าของ 23 ธ.ค. 2569)
 */
export const QUALIFIED_THROUGH_ROUND_SQL = (nextAt) => `c.qualification_status = 'qualified' AND (${nextAt} IS NULL OR c.first_matched_at < ${nextAt})`;

export const FINISHED_JARVIS_SCRAPES_SQL = `SELECT t.source_request_no AS request_no,
         COALESCE(${ROUND_TARGET_SQL("to_jsonb(r)->'job_snapshot'")}, NULLIF(t.target_count, 0), t.progress_target, 0)::int AS target,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'qualified' AND c.first_matched_at >= r.created_at)::int AS qualified,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'needs_review' AND c.first_matched_at >= r.created_at)::int AS waiting,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'qualified')::int AS qualified_total
    FROM scrape_tasks t
    JOIN "jarvis_rm".job_posting_requests r
      ON r.request_no = t.source_request_no AND r.status = 'in_progress' AND to_jsonb(r)->>'request_type' = 'scraping'
    LEFT JOIN scrape_task_candidates c ON c.task_id = t.id
   WHERE t.source_request_no IS NOT NULL AND t.status IN ('done', 'partial')
   GROUP BY t.id, r.id`;

/** $1 = request_no · $2 = status · $3 = notes — ปิดเมื่องานยังจบอยู่จริง (กันสั่งใหม่แทรกระหว่างอ่านกับเขียน) */
export const CLOSE_JARVIS_SCRAPE_SQL = `UPDATE "jarvis_rm".job_posting_requests r
    SET status = $2, notes = $3, updated_at = now()
   FROM scrape_tasks t
  WHERE r.request_no = $1 AND t.source_request_no = r.request_no
    AND t.status IN ('done', 'partial')
    AND r.status = 'in_progress'
    AND to_jsonb(r)->>'request_type' = 'scraping'
  RETURNING r.request_no`;

/**
 * ผลของงานที่ค้นจบ → สถานะ + notes ที่เขียนลงใบ Jarvis
 * ครบเป้า = เสร็จ · ผ่านเกณฑ์บางส่วน = เจอบางส่วน (Jarvis ยังเป็น completed) · ไม่มีใครผ่านเกณฑ์ = ไม่สำเร็จ (สั่งใหม่ได้)
 * qualified = คนที่เจอในรอบนี้ · qualified_total = ผ่านเกณฑ์รวมทุกรอบของเลขใบนี้จนจบรอบนี้
 * เจ้าของ 23 ธ.ค. 2569: สั่งซ้ำแล้วรอบนี้ได้ไม่ถึงเป้า แต่ยอดรวมถึงเป้าแล้ว = "ได้ครบ" (LAO6912013 รอบนี้ 6 รวม 26 เป้า 10)
 * ไม่นับยอดรวมให้รอบที่ไม่ได้ค้นจริง (searched_since = false) — ใบก่อน 8 ธ.ค. ที่ปิดทันทีโดยไม่ค้น ห้ามกลับเป็น "ได้ครบ"
 * นิยามเดียวกับ runTask() ฝั่งเครื่องค้น (allMatched)
 */
export function scrapeOutcome({ target, qualified, waiting = 0, qualified_total = null, searched_since = null }) {
  const goal = Math.max(0, Number(target) || 0);
  const got = Math.max(0, Number(qualified) || 0);
  const total = searched_since === false ? got : Math.max(got, Number(qualified_total) || 0);
  const pending = Math.max(0, Number(waiting) || 0);
  const waitText = pending > 0 ? ` · รอตรวจอีก ${pending} คน` : '';
  if (got > 0 && got >= goal) {
    return { status: 'completed', label: 'เสร็จ', notes: `ได้ครบ: ผ่านเกณฑ์ ${got}${goal ? `/${goal}` : ''} คน` };
  }
  if (goal > 0 && total >= goal) {
    return { status: 'completed', label: 'เสร็จ', notes: `ได้ครบ: ผ่านเกณฑ์ ${total}/${goal} คน` };
  }
  if (got > 0) {
    return { status: 'completed', label: 'เจอบางส่วน', notes: `เจอบางส่วน: ผ่านเกณฑ์ ${got}/${goal} คน${waitText}` };
  }
  return { status: 'rejected', label: 'ไม่สำเร็จ', notes: `ตีกลับ: ค้นครบทุกคำแล้ว ไม่เจอคนผ่านเกณฑ์${waitText}` };
}

/**
 * งาน Scrap ที่มาจาก Jarvis ล้มจนหมดรอบลองใหม่ → เขียนใบใน Jarvis เป็น "ไม่สำเร็จ" พร้อมเหตุ
 * เดิมไม่เขียนอะไรกลับ ใบค้าง "กำลังทำ" และ Jarvis ล็อกปุ่มสั่งใหม่ (LMO6911012 ล้ม 13 พ.ย. 2569 ยังค้างถึง 16 พ.ย.)
 * Jarvis อ่าน status 'rejected' = "ไม่สำเร็จ" แสดงเหตุจาก notes (ตัด "ตีกลับ: " ออก) และเปิดปุ่ม "สั่งใหม่"
 */

/** เหตุ 1 ประโยคที่คนสั่งงานอ่านรู้เรื่อง — ข้อความดิบยังอยู่ในหน้างาน Scrap ของเรา */
export function scrapeFailNote(error) {
  const raw = String(error ?? '').replace(/\s+/g, ' ').trim();
  const lower = raw.toLowerCase();
  if (raw.includes('JOBBKK_FILTER_NOT_APPLIED') && raw.includes('จังหวัด')) {
    return 'JobBKK เลือกจังหวัดในหน้าค้นหาไม่ได้ ระบบจึงหยุดเพื่อไม่ดึงคนทั้งประเทศมาปน';
  }
  if (raw.includes('JOBBKK_FILTER_NOT_APPLIED')) {
    return 'JobBKK เลือกตำแหน่งในหน้าค้นหาไม่ได้ ระบบจึงหยุดเพื่อไม่ดึงคนตำแหน่งอื่นมาปน';
  }
  if (lower.includes('captcha') || lower.includes('checkpoint') || raw.includes('ยืนยันตัวตน')) {
    return 'เว็บหางานขอยืนยันตัวตน ต้องให้คนเข้าไปตรวจบัญชีก่อน';
  }
  if (raw.includes('รหัสผ่านไม่ถูกต้อง') || lower.includes('wrong password')) return 'รหัสบัญชีเว็บหางานไม่ถูกต้อง';
  if (raw.includes('เครื่องค้นหาเข้าเว็บหางานไม่ได้') || /net::err_(cert|ssl|name_not|internet_disc|connection|timed_out|proxy|address_unr|tunnel|network)/.test(lower)) {
    return 'เครื่องค้นหาเข้าเว็บหางานไม่ได้ติดกันเกิน 3 วัน ต้องให้ IT ตรวจอินเทอร์เน็ตของเครื่องค้นหา';
  }
  if (raw.includes('โควต้าค้นหาวันนี้เต็ม') || lower.includes('daily cap reached') || lower.includes('provider daily cap')) {
    return 'โควต้าค้นหาวันนี้เต็มแล้ว ยังไม่ได้ค้น ให้สั่ง Scrap ใหม่พรุ่งนี้';
  }
  if (raw.includes('CONTACT_REVEAL_BLOCKED')) return 'เว็บหางานไม่เปิดเบอร์ผู้สมัคร ต้องให้คนตรวจบัญชีและแพ็กเกจดูเบอร์ของเว็บหางานก่อน';
  if (lower.includes('locator.click') || lower.includes('timeout')) return 'กดช่องค้นหาบนเว็บหางานไม่สำเร็จ';
  const first = raw.split(' · ')[0];
  return (first || 'ค้นหาไม่สำเร็จ').slice(0, 200);
}

/**
 * SQL ปิดใบ Scrap ใน Jarvis ของงานนี้เป็นไม่สำเร็จ · $1 = scrape_tasks.id · $2 = notes
 * เปลี่ยนเฉพาะใบที่ยังเปิดอยู่ (pending/in_progress) และเป็นชนิด scraping — ใบโพสต์ของเลขเดียวกันไม่โดน
 */
export const REJECT_JARVIS_SCRAPE_SQL = `UPDATE "jarvis_rm".job_posting_requests r
    SET status = 'rejected', notes = $2, updated_at = now()
   FROM scrape_tasks t
  WHERE t.id = $1 AND t.source_request_no IS NOT NULL AND r.request_no = t.source_request_no
    AND r.status IN ('pending', 'in_progress')
    AND to_jsonb(r)->>'request_type' = 'scraping'
  RETURNING r.request_no`;

export function rejectJarvisScrapeParams(taskId, error) {
  return [taskId, `ตีกลับ: ${scrapeFailNote(error)}`];
}

/**
 * งาน Scrap ที่รอคิว (เครื่องเข้าเว็บไม่ได้ · โควต้าวันนี้เต็ม): ใบใน Jarvis คง "กำลังทำ" แต่จดเหตุ "รอคิว: …" ไว้ใน notes ให้ Jarvis โชว์
 * $1 = scrape task id · $2 = notes
 */
export const WAIT_JARVIS_SCRAPE_SQL = `UPDATE "jarvis_rm".job_posting_requests r
    SET notes = $2, updated_at = now()
   FROM scrape_tasks t
  WHERE t.id::text = $1 AND r.request_no = t.source_request_no
    AND r.status = 'in_progress'
    AND to_jsonb(r)->>'request_type' = 'scraping'
  RETURNING r.request_no`;

/**
 * ใบ Scrap ใน Jarvis ที่ "กำลังทำ" แต่ไม่มีงานค้นในคิวเลย (26 พ.ย. 2569)
 * - LAO6909004 สั่ง 20 พ.ย. 08:20 ตอนไม่มีเครื่องค้นเปิด ระบบไม่สร้างงาน ใบค้าง 6 วัน
 * - LAO6910025 งานค้นถูกข้ามเพราะ "กำลังรันในอีกช่อง" แล้วช่องนั้นค้างตาย ไม่มีใครเขียนกลับ Jarvis
 * เจ้าของเลือก: ส่งเข้าคิวให้เอง 1 ครั้ง ถ้าค้างซ้ำค่อยตีกลับพร้อมเหตุให้สั่งใหม่
 * ไม่แตะใบที่มีงานรอ/กำลังรัน (รวมงานที่รอโควต้าหรือรอเน็ต) และงานที่ค้นจบแล้ว (completeJarvisScrapes ปิดให้)
 */
export const STUCK_SCRAPE_MINUTES = 15;
export const STUCK_JARVIS_SCRAPES_SQL = `WITH latest AS (
    SELECT DISTINCT ON (r.request_no) r.request_no, r.status, r.created_at, r.updated_at
      FROM "jarvis_rm".job_posting_requests r
     WHERE to_jsonb(r)->>'request_type' = 'scraping'
     ORDER BY r.request_no, r.created_at DESC)
  SELECT l.request_no, t.id::text AS task_id, t.connector_id::text AS connector_id, t.enabled, t.criteria, c.platform,
         (SELECT w.owner_user FROM work_queue w WHERE w.ref_id = t.id::text AND w.type = 'scrape' ORDER BY w.created_at DESC LIMIT 1) AS owner_user,
         EXISTS (SELECT 1 FROM work_queue w WHERE w.ref_id = t.id::text AND w.type = 'scrape'
                  AND w.created_at >= l.created_at AND w.payload->>'auto_requeue' = 'true') AS already_requeued
    FROM latest l
    JOIN scrape_tasks t ON t.source_request_no = l.request_no
    JOIN connectors c ON c.id = t.connector_id
   WHERE l.status = 'in_progress'
     AND l.updated_at < now() - interval '${STUCK_SCRAPE_MINUTES} minutes'
     AND t.status NOT IN ('running', 'done', 'partial')
     AND NOT EXISTS (SELECT 1 FROM work_queue w WHERE w.ref_id = t.id::text AND w.type = 'scrape' AND w.status IN ('queued', 'running'))`;

/** $1 connector_key · $2 task id · $3 payload · $4 owner · $5 preferred worker (null = เครื่องไหนก็ได้) */
export const REQUEUE_STUCK_SCRAPE_SQL = `INSERT INTO work_queue (type, module, connector_key, ref_id, payload, owner_user, preferred_worker)
  SELECT 'scrape', 'scraper', $1, $2, $3::jsonb, $4, $5
   WHERE NOT EXISTS (SELECT 1 FROM work_queue w WHERE w.ref_id = $2 AND w.status IN ('queued', 'running'))
  RETURNING id`;

export const STUCK_REQUEUE_NOTE = 'รอคิว: งานค้นหลุดจากคิว ระบบส่งค้นใหม่ให้เองแล้ว';

/** ใบค้างใบนี้ต้องทำอะไร: ส่งเข้าคิวใหม่ หรือ ตีกลับ (ส่งเองไปแล้ว 1 ครั้งยังค้าง / คนกดปิดงานไว้) */
export function stuckScrapeAction(row = {}) {
  if (row.enabled === false) {
    return { action: 'reject', notes: 'ตีกลับ: งานค้นถูกปิดไว้ในระบบ So Scraping กรุณาสั่งใหม่' };
  }
  if (row.already_requeued) {
    return { action: 'reject', notes: 'ตีกลับ: งานค้นหลุดจากคิวซ้ำ ระบบส่งค้นใหม่ให้แล้ว 1 ครั้งแต่ยังค้าง กรุณาสั่งใหม่' };
  }
  const criteria = row.criteria && typeof row.criteria === 'object' ? row.criteria : {};
  const preferred = String(criteria.preferred_worker ?? '').trim() || null;
  return {
    action: 'requeue',
    notes: STUCK_REQUEUE_NOTE,
    params: [`${row.platform}:${row.connector_id}`, String(row.task_id), JSON.stringify({ ...criteria, auto_requeue: true }), row.owner_user ?? null, preferred],
  };
}

/**
 * ผลในใบ Jarvis ต้องตรงกับจำนวนจริงเสมอ (เจ้าของ 26 พ.ย. 2569 "ห้ามให้ Status ไม่ตรงกันอีก")
 * เดิมเขียนผลครั้งเดียวตอนค้นจบ แล้วจำนวนจริงเปลี่ยนทีหลัง (ล้างอีเมลตัวอย่าง · ลบคนที่ติดต่อไม่ได้ · ดึงเบอร์คืน)
 * ใบจึงค้าง "ได้ครบ 20/20" ทั้งที่เหลือ 5 คน (OPL6908045) · 31 ใบเลขไม่ตรงในวันที่ตรวจ
 * ตัวนี้เลือกเฉพาะใบล่าสุดที่ปิดแล้วด้วยผลการค้น (ได้ครบ / เจอบางส่วน / ตีกลับเพราะไม่เจอ) และไม่มีงานค้นค้างอยู่
 * ใบที่ตีกลับเพราะเครื่อง/เว็บมีปัญหา ดูด้วย แต่เปลี่ยนเฉพาะเมื่อมีคนผ่านเกณฑ์ (ใบที่ยกเลิกคิวไม่แตะ — คนตัดสินให้หยุดแล้ว)
 * ที่เจอตั้งแต่สั่งใบนี้ (qualified_since) — ตรวจระบบ 5 ธ.ค. 2569: ใบตีกลับเพราะเครื่องพังค้าง "ไม่สำเร็จ" ตลอดไป
 * ทั้งที่รอบนั้นได้คนไปแล้วบางส่วน หรือมีคนกด "รันตอนนี้" จนได้ครบทีหลัง
 * ไม่นับคนที่เจอก่อนสั่งใบนี้ (ของใบเก่าเลขเดียวกัน) กันใบที่ไม่ได้ค้นจริงกลายเป็นได้คน
 */
export const RESULT_NOTE_RE = /^(ได้ครบ:|เจอบางส่วน:|ตีกลับ: ค้นครบทุกคำแล้ว)/;
/**
 * ใบที่ปิดไปแล้วโดยไม่ได้ค้นเลย (ก่อน 8 ธ.ค. 2569 สั่งใหม่ = นับคนของรอบก่อนแล้วปิดทันที) และรอบนี้ไม่ได้คนใหม่
 * ห้ามเขียนว่า "ค้นครบทุกคำแล้ว" เพราะไม่ได้ค้น — บอกตามจริงให้คนสั่งรู้ว่าสั่งใหม่ได้
 */
export const NOT_SEARCHED_NOTE = 'ตีกลับ: รอบนี้ระบบไม่ได้ค้นหาใหม่ ยังไม่มีคนใหม่ สั่ง Scrap ใหม่ได้';
const AUTO_REJECT_PREFIX = 'ตีกลับ:';
// ทุกรอบที่สั่ง ไม่ใช่แค่ใบล่าสุด: คนของรอบ = เจอตั้งแต่กดสั่งรอบนั้นจนถึงกดสั่งรอบถัดไป
// แบ่งแบบเดียวกับที่ Jarvis แบ่งรายชื่อตามรอบ (scrapCandidates.ts ใช้ first_matched_at เทียบเวลาสั่ง)
// เพราะใบรอบก่อน ๆ ของ LAM ค้างว่า "ได้ครบ 20/20" ทั้งที่รอบนั้นไม่ได้ค้นเลย (เจ้าของ 8 ธ.ค. 2569)
const IN_ROUND = (col) => `${col} >= l.created_at AND (l.next_at IS NULL OR ${col} < l.next_at)`;
export const CLOSED_JARVIS_RESULTS_SQL = `WITH rounds AS (
    SELECT r.id, r.request_no, r.status, r.notes, r.created_at,
           ${ROUND_TARGET_SQL("to_jsonb(r)->'job_snapshot'")} AS round_target,
           lead(r.created_at) OVER (PARTITION BY r.request_no ORDER BY r.created_at) AS next_at
      FROM "jarvis_rm".job_posting_requests r
     WHERE to_jsonb(r)->>'request_type' = 'scraping' AND r.status <> 'cancelled')
  SELECT l.id::text AS req_id, l.request_no, l.status, l.notes,
         COALESCE(l.round_target, NULLIF(t.target_count, 0), t.progress_target, 0)::int AS target,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'qualified' AND ${IN_ROUND('c.first_matched_at')})::int AS qualified,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'needs_review' AND ${IN_ROUND('c.first_matched_at')})::int AS waiting,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'qualified' AND ${IN_ROUND('c.first_matched_at')})::int AS qualified_since,
         count(c.candidate_id) FILTER (WHERE c.qualification_status = 'needs_review' AND ${IN_ROUND('c.first_matched_at')})::int AS waiting_since,
         count(c.candidate_id) FILTER (WHERE ${QUALIFIED_THROUGH_ROUND_SQL('l.next_at')})::int AS qualified_total,
         EXISTS (SELECT 1 FROM scrape_runs sr WHERE sr.task_id = t.id AND ${IN_ROUND('sr.started_at')}) AS searched_since
    FROM rounds l
    JOIN scrape_tasks t ON t.source_request_no = l.request_no
    LEFT JOIN scrape_task_candidates c ON c.task_id = t.id
   WHERE l.created_at > now() - interval '60 days'
     AND l.status IN ('completed', 'rejected')
     AND (l.notes LIKE 'ได้ครบ:%' OR l.notes LIKE 'เจอบางส่วน:%' OR (l.status = 'rejected' AND l.notes LIKE '${AUTO_REJECT_PREFIX}%'))
     AND (l.next_at IS NOT NULL OR (t.status NOT IN ('running', 'queued')
     AND NOT EXISTS (SELECT 1 FROM work_queue w WHERE w.ref_id = t.id::text AND w.type = 'scrape' AND w.status IN ('queued', 'running'))))
   GROUP BY l.id, l.request_no, l.status, l.notes, l.created_at, l.next_at, l.round_target, t.id`;

/** $1 = Jarvis row id · $2 status · $3 notes · $4 notes เดิม (เขียนเฉพาะเมื่อไม่มีใครแก้ระหว่างอ่านกับเขียน) */
export const REFRESH_JARVIS_RESULT_SQL = `UPDATE "jarvis_rm".job_posting_requests
    SET status = $2, notes = $3, updated_at = now()
  WHERE id::text = $1 AND notes = $4 AND status IN ('completed', 'rejected')
  RETURNING request_no`;

/** ผลที่ควรเป็นตามจำนวนจริง · null = ตรงอยู่แล้วหรือไม่ใช่ใบที่ปิดด้วยผลการค้น */
export function refreshedJarvisResult(row = {}) {
  const notes = String(row.notes ?? '');
  if (!RESULT_NOTE_RE.test(notes)) {
    // ตีกลับด้วยเหตุอื่น: เปลี่ยนเมื่อใบนี้ได้คนผ่านเกณฑ์จริงแล้วเท่านั้น ไม่งั้นคงเหตุเดิมไว้ให้คนสั่งอ่าน
    // ใบที่ยกเลิกคิว (คนสั่งหยุด หรือบัญชีหมดอายุ) = คนตัดสินแล้วว่าไม่ค้นต่อ คงตีกลับไว้ ไม่เปลี่ยนให้
    if (row.status !== 'rejected' || !notes.startsWith(AUTO_REJECT_PREFIX) || notes.includes('ยกเลิกคิว')) return null;
    if (!(Number(row.qualified_since) > 0)) return null;
    return scrapeOutcome({ target: row.target, qualified: row.qualified_since, waiting: row.waiting_since, qualified_total: row.qualified_total, searched_since: row.searched_since });
  }
  let out = scrapeOutcome(row);
  if (out.status === 'rejected' && row.searched_since === false) out = { ...out, notes: NOT_SEARCHED_NOTE };
  if (out.status === row.status && out.notes === row.notes) return null;
  return out;
}
