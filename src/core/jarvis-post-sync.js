import { shortFailReason, thaiDateTime, UNCONFIRMED_GRACE_MS, unconfirmedReason } from './order-groups.js';

/**
 * ใบสั่งโพสต์ใน Jarvis ที่ยัง "กำลังดำเนินการ" — ดูผลของรอบโพสต์ที่สั่งหลังใบนั้น แล้วเปลี่ยนสถานะใน Jarvis
 * - มีกลุ่มที่ได้ลิงก์โพสต์ → posted (เจ้าของ 9 พ.ย. 2569: สำเร็จ = มีลิงก์ให้กดดูได้ · เดิมนับแค่ "กดโพสต์สำเร็จ" ก็ posted)
 * - กดโพสต์แล้วแต่ยังหาโพสต์ในกลุ่มไม่เจอ → รอ 24 ชม. หลังรอบสุดท้ายจบ (เก็บคอมเมนต์รอบถัดไปอาจหาลิงก์เจอ) แล้วค่อยตีกลับ
 * - ทุกรอบจบแล้วไม่สำเร็จสักกลุ่ม → rejected พร้อม notes "ตีกลับ: เหตุ" ให้คนสั่งแก้แล้วสั่งใหม่
 * รอบของใบ = รอบโพสต์ของ job jv-<เลข> ที่สั่งหลังแถวนี้และก่อนแถวถัดไปของใบขอเดียวกัน (กด "สั่งใหม่" = แถวใหม่)
 * รวมรอบที่สลับบัญชีมาโพสต์แทน (assignment เลขใหม่ แต่ job เดิม) · ลิงก์/การกดโพสต์นับเฉพาะของรอบเหล่านี้ (post_logs.run_id)
 * เดิมนับลิงก์ของ job ทั้งหมดหลังเวลาสร้างแถว ลิงก์ของรอบแถวก่อนที่ยังวิ่งอยู่จึงทำให้แถวใหม่ขึ้น posted ทั้งที่รอบตัวเองไม่ได้ลิงก์
 *
 * ใบที่ปิดแล้ว (posted / ตีกลับโดยระบบนี้) ตรวจซ้ำทุกรอบไม่เกิน 30 วัน — planClosedJarvisPostFixes
 *
 * นิยามเดียว ใช้สองที่: หน้าเว็บ (ตอนเปิดหน้า) และเครื่อง worker (ทุก 5 นาที) — Jarvis ไม่ได้ถามสถานะเอง
 * ใบขอเดียวกันมีได้หลายแถวใน Jarvis จึงแก้ทีละแถวด้วย id เท่านั้น
 *
 * @param {(sql: string, params?: unknown[]) => Promise<any[]>} rowsOf คืน rows ของ query
 * @param {{ autopostSchema: string }} opts
 */
const NO_GROUP_POSTED = 'ไม่มีกลุ่มที่โพสต์ได้ในรอบนี้';
/** run_logs ของกลุ่มที่ไม่ได้โพสต์เพราะใส่พื้นหลังสีไม่ได้ (autopost/server/post-background.js BG_FAIL_PREFIX · 11 ธ.ค. 2569) */
const BG_FAIL_KIND = 'post_bg_failed';
const BG_FAIL_PREFIX = 'ไม่ได้โพสต์ ใส่พื้นหลังสีไม่ได้:';
/** โน้ตใบที่โพสต์ได้บางกลุ่ม บางกลุ่มใส่พื้นหลังไม่ได้ — ขึ้นต้นคำนี้ ใช้รู้ว่าเป็นโน้ตของระบบนี้ เขียนทับได้ */
const BG_PARTIAL_PREFIX = 'โพสต์ได้ ';

/** เหตุจากข้อความ run_logs: ตัดคำนำหน้าและ "(งาน → กลุ่ม 123)" ท้ายออก */
export function bgFailWhy(message) {
  const m = String(message ?? '').replace(/\s+/g, ' ').trim();
  const body = m.startsWith(BG_FAIL_PREFIX) ? m.slice(BG_FAIL_PREFIX.length) : m;
  return body.replace(/\s*\(.*→ กลุ่ม \d+\)\s*$/, '').trim().slice(0, 160) || 'ไม่ทราบสาเหตุ';
}

/**
 * เหตุที่คอมเมนต์ข้อความเต็มใต้โพสต์ยังไม่ลง ให้คนทีมสรรหาอ่าน (post_logs.caption_comment_error ของตัวโพสต์ · 11 ธ.ค. 2569)
 * ข้อความเทคนิคไม่ขึ้นโน้ต — อ่านต่อได้ที่ post_logs
 */
export function commentFailWhy(error) {
  const e = String(error ?? '');
  if (/ยังไม่ขึ้นกลุ่ม|รออนุมัติ/.test(e) && !/ไม่เจอช่องคอมเมนต์/.test(e)) return 'โพสต์รอแอดมินอนุมัติ ระบบจะคอมเมนต์ให้เมื่อโพสต์ขึ้น';
  if (/ไม่เจอช่องคอมเมนต์/.test(e)) return 'ระบบหาช่องคอมเมนต์ใต้โพสต์ไม่เจอ ระบบจะลองใหม่ในรอบเก็บคอมเมนต์';
  return 'ระบบคอมเมนต์ไม่สำเร็จ ระบบจะลองใหม่ในรอบเก็บคอมเมนต์';
}

/** ใบที่ระบบนี้ตีกลับขึ้นต้นด้วยคำนี้เสมอ — ใช้แยกจากใบที่คนใน Jarvis ตีกลับเอง (ห้ามเปลี่ยนคำโดยไม่แก้ตัวตรวจซ้ำ) */
const AUTO_REJECT_PREFIX = 'ตีกลับ:';
/**
 * โน้ตระหว่างรอยืนยันโพสต์ (11 ธ.ค. 2569 เจ้าของ: ใบค้าง "กำลังทำ" 2 ชม. ทั้งที่รอบโพสต์จบแล้ว ไม่รู้ว่ารออะไร)
 * กดโพสต์แล้วแต่ยังหาโพสต์ไม่เจอ = ยังตัดสินไม่ได้ (แอดมินกลุ่มอาจอนุมัติทีหลัง) → สถานะคงเดิม แต่โน้ตบอกตรง ๆ ว่ารออะไรถึงเมื่อไร
 * เจอโพสต์ = ลบโน้ตนี้แล้วเป็น posted · ครบเวลาไม่เจอ = ตีกลับพร้อมเหตุ
 */
const UNCONFIRMED_NOTE_PREFIX = 'รอยืนยันโพสต์:';


/** โน้ตของใบที่กดโพสต์แล้วแต่ยังหาโพสต์ไม่เจอ · deadlineMs = เวลาที่จะตีกลับถ้ายังไม่เจอ */
export function unconfirmedNote(clicked, deadlineMs) {
  return `${UNCONFIRMED_NOTE_PREFIX} กดโพสต์แล้ว ${clicked} กลุ่ม แต่ยังหาโพสต์ในกลุ่มไม่เจอ (แอดมินกลุ่มอาจยังไม่อนุมัติ) · ระบบหาต่อถึง ${thaiDateTime(deadlineMs)} ถ้ายังไม่เจอจะตีกลับ`;
}

/** โน้ตเดิมเขียนทับได้ไหม — ว่าง หรือเป็นโน้ตรอยืนยันของระบบนี้เอง (ไม่ทับโน้ตที่คนพิมพ์) */
function ownsPendingNote(notes) {
  const n = String(notes ?? '').trim();
  return !n || n.startsWith(UNCONFIRMED_NOTE_PREFIX);
}

/** แถวใบสั่งโพสต์ข้อความใน Jarvis + เวลาสร้างแถวถัดไปของใบขอเดียวกัน (ขอบบนของรอบที่เป็นของแถวนี้) */
const ORDER_ROWS_SQL = `
  SELECT * FROM (
    SELECT r.id::text AS id, r.request_no, r.status, r.notes, r.created_at,
           lead(r.created_at) OVER (PARTITION BY r.request_no ORDER BY r.created_at) AS next_at,
           COALESCE(to_jsonb(r)->'job_snapshot' ? 'phone_box_posts', false) AS phone_box,
           CASE WHEN jsonb_typeof(to_jsonb(r)->'job_snapshot'->'group_ids') = 'array'
                THEN jsonb_array_length(to_jsonb(r)->'job_snapshot'->'group_ids') ELSE 0 END AS planned
      FROM "jarvis_rm".job_posting_requests r
     WHERE COALESCE(NULLIF(to_jsonb(r)->>'request_type', ''), 'content') = 'content'
       AND to_jsonb(r)->'job_snapshot' ? 'caption'
       AND r.created_at > now() - interval '45 days'
  ) x
  WHERE x.created_at > now() - interval '30 days'`;

export async function syncJarvisPostOrders(rowsOf, { autopostSchema }) {
  if (!/^[A-Za-z0-9_-]+$/.test(autopostSchema)) throw new Error(`autopost schema ไม่ถูกต้อง: ${autopostSchema}`);
  const AP = `"${autopostSchema}"`;
  // worker เรียกใน transaction ที่ถือ advisory lock — ห้ามรอล็อกแถว Jarvis นาน (24 พ.ย. 2569 ล็อกค้างทั้งบริษัทเข้า Jarvis ไม่ได้)
  // นอก transaction (หน้าเว็บ) SET LOCAL ไม่มีผล แค่ Postgres เตือน — pool ฝั่งเว็บตั้ง statement_timeout ไว้แล้ว
  await rowsOf(`SET LOCAL lock_timeout = '3s'`);
  await rowsOf(`SET LOCAL statement_timeout = '60s'`);
  const rows = await rowsOf(`${ORDER_ROWS_SQL} AND x.status = 'in_progress'`);
  /** อ่านให้ครบก่อน แล้วค่อยเขียนทีเดียวท้ายสุด — แถว Jarvis ถูกล็อกแค่ช่วงเขียนสั้น ๆ ก่อน COMMIT */
  const plan = [];
  for (const row of rows) {
    const jobId = jobIdOf(row.request_no);
    const runs = await runsOfRow(rowsOf, AP, jobId, row);
    if (!runs.length) continue;
    const runIds = runs.map((r) => r.run_id).filter(Boolean);
    const { links, clicked } = await evidenceOfRuns(rowsOf, AP, jobId, runIds);
    if (links > 0) {
      // โน้ตรอยืนยันของระบบนี้หมดหน้าที่แล้ว — ล้างออก (ตัวตรวจใบปิดแล้วเขียนโน้ตที่ตรงของจริงต่อเอง)
      const clear = String(row.notes ?? '').trim().startsWith(UNCONFIRMED_NOTE_PREFIX) ? '' : null;
      plan.push({ row, from: 'in_progress', status: 'posted', note: clear });
      continue;
    }
    if (runs.some((r) => r.status === 'queued' || r.status === 'running')) continue;
    if (clicked > 0 && Date.now() - lastFinishedMs(runs) < UNCONFIRMED_GRACE_MS) {
      const note = unconfirmedNote(clicked, lastFinishedMs(runs) + UNCONFIRMED_GRACE_MS);
      if (ownsPendingNote(row.notes) && String(row.notes ?? '').trim() !== note) {
        plan.push({ row, from: 'in_progress', status: 'in_progress', note, pending: true });
      }
      continue;
    }
    const attempts = runIds.length
      ? await rowsOf(
        `SELECT l.group_id, g.name AS group_name, l.level, l.message, l.meta->>'kind' AS kind
           FROM ${AP}.run_logs l
           LEFT JOIN ${AP}.groups g ON g.fb_group_id::text = l.group_id
          WHERE l.run_id = ANY($1::text[]) AND l.group_id IS NOT NULL AND l.level IN ('success', 'warn', 'error')
          ORDER BY l.created_at DESC`,
        [runIds],
      )
      : [];
    const parts = [];
    if (clicked > 0) parts.push(`กดโพสต์แล้ว ${clicked} กลุ่ม แต่หาโพสต์ในกลุ่มไม่เจอภายใน 24 ชม. (แอดมินอาจยังไม่อนุมัติหรือลบไปแล้ว)`);
    const reason = postRoundFailureReason(runs[0], attempts);
    if (!(clicked > 0 && reason === NO_GROUP_POSTED)) parts.push(reason);
    const note = `${AUTO_REJECT_PREFIX} ${parts.join(' · ')}`;
    plan.push({ row, from: 'in_progress', status: 'rejected', note });
  }
  plan.push(...(await planClosedJarvisPostFixes(rowsOf, AP)));
  const result = { posted: [], rejected: [], pending: [] };
  for (const p of plan) {
    if (await setRowStatus(rowsOf, p.row.id, p.from, p.status, p.note)) result[p.pending || p.status === 'in_progress' ? 'pending' : p.status].push(p.row.request_no);
  }
  return result;
}

/**
 * ตรวจซ้ำใบที่ปิดแล้ว (เจ้าของ 4 ธ.ค. 2569 "ต่อไปห้ามให้ Status ไม่ตรงกันอีก")
 * ตรวจ 4 ธ.ค.: 228 ใบของระบบนี้ใน 30 วัน ไม่ตรง 22 ใบ เพราะเดิมแก้แค่ใบที่ยัง in_progress
 * - posted แต่ตอนนี้ไม่มีลิงก์ของรอบตัวเองสักกลุ่ม (18 ใบ: ลิงก์ที่จับได้ถูกล้างเพราะเป็นโพสต์ของงานอื่น
 *   หรือเดิมนับลิงก์ของรอบแถวก่อน) → ตีกลับ เมื่อไม่มีรอบค้างและรอบสุดท้ายจบเกิน 24 ชม. (รอบเก็บคอมเมนต์ยังหาลิงก์ใหม่ได้)
 * - ระบบนี้ตีกลับไปแล้ว แต่ภายหลังเจอลิงก์ (4 ใบ: แอดมินกลุ่มอนุมัติหลัง 24 ชม.) → posted
 * ไม่แตะ: ใบของ Phone Box · ใบที่คนใน Jarvis ตีกลับเอง · ใบที่ไม่มีรอบโพสต์ของระบบนี้ (ระบบนี้ไม่ได้เป็นคนทำ)
 * กลับไปกลับมาได้ตามของจริง: ตีกลับแล้วเจอลิงก์ทีหลังก็กลับเป็น posted
 */
export async function planClosedJarvisPostFixes(rowsOf, AP) {
  // คำสั่งเดียวทั้งชุด — worker เรียกใน transaction ทุก 5 นาที ห้ามยิงทีละใบ (ลองกับของจริง 4 ธ.ค.: 451 คำสั่ง 30 วิ)
  const rows = await rowsOf(
    `WITH o AS (
       ${ORDER_ROWS_SQL} AND NOT x.phone_box
         AND (x.status = 'posted' OR (x.status = 'rejected' AND x.notes LIKE $1))
     ), runs AS (
       SELECT o.id AS row_id, q.run_id, q.status, q.finished_at, q.created_at,
              NULLIF(to_jsonb(q)->>'stop_reason', '') AS stop_reason
         FROM o JOIN ${AP}.post_run_queue q
           ON q.created_at >= o.created_at AND (o.next_at IS NULL OR q.created_at < o.next_at)
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(q.assignment_ids::jsonb) a
                        JOIN ${AP}.assignments asg ON asg.id = a
                       WHERE asg.job_ids ? ('jv-' || lower(o.request_no)))
     )
     SELECT o.id, o.request_no, o.status, o.notes, o.planned,
            (SELECT runs.stop_reason FROM runs WHERE runs.row_id = o.id ORDER BY runs.created_at DESC LIMIT 1) AS stop_reason,
            (SELECT count(DISTINCT p.group_id) FROM ${AP}.post_logs p
              WHERE p.job_id = 'jv-' || lower(o.request_no) AND COALESCE(p.post_link, '') <> ''
                AND p.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id))::int AS linked_groups,
            -- กดโพสต์แล้ว แต่ยังไม่มีลิงก์ของกลุ่มนั้น (รอยืนยัน / ครบเวลาแล้ว = ไม่ขึ้น)
            (SELECT count(DISTINCT l.group_id) FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.level = 'success'
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)
                AND NOT EXISTS (SELECT 1 FROM ${AP}.post_logs p
                                 WHERE p.job_id = l.job_id AND p.group_id = l.group_id AND COALESCE(p.post_link, '') <> ''
                                   AND p.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)))::int AS unconfirmed_groups,
            -- ลองแล้วไม่สำเร็จ (ไม่นับใส่พื้นหลังสีไม่ได้ ซึ่งมีส่วนของตัวเอง)
            (SELECT count(DISTINCT l.group_id) FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.level IN ('warn', 'error')
                AND COALESCE(l.meta->>'kind', '') <> '${BG_FAIL_KIND}'
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)
                AND NOT EXISTS (SELECT 1 FROM ${AP}.run_logs s
                                 WHERE s.job_id = l.job_id AND s.group_id = l.group_id AND (s.level = 'success' OR s.meta->>'kind' = '${BG_FAIL_KIND}')
                                   AND s.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)))::int AS failed_groups,
            (SELECT l.message FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.level IN ('warn', 'error') AND l.group_id IS NOT NULL
                AND COALESCE(l.meta->>'kind', '') <> '${BG_FAIL_KIND}'
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)
              ORDER BY l.created_at DESC LIMIT 1) AS fail_message,
            (SELECT count(DISTINCT l.group_id) FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.group_id IS NOT NULL AND l.level IN ('success', 'warn', 'error')
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id))::int AS attempted_groups,
            (SELECT count(*) FROM runs WHERE runs.row_id = o.id)::int AS runs,
            (SELECT count(*) FROM runs WHERE runs.row_id = o.id AND runs.status IN ('queued', 'running'))::int AS active,
            (SELECT max(runs.finished_at) FROM runs WHERE runs.row_id = o.id) AS last_finished,
            (SELECT count(*) FROM ${AP}.post_logs p
              WHERE p.job_id = 'jv-' || lower(o.request_no) AND COALESCE(p.post_link, '') <> ''
                AND p.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id))::int AS links,
            (SELECT count(DISTINCT l.group_id) FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.level = 'success'
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id))::int AS clicked,
            -- กลุ่มที่ไม่ได้โพสต์เพราะใส่พื้นหลังสีไม่ได้ และไม่ได้โพสต์สำเร็จในรอบอื่นของใบนี้
            (SELECT count(DISTINCT l.group_id) FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.meta->>'kind' = '${BG_FAIL_KIND}'
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)
                AND NOT EXISTS (SELECT 1 FROM ${AP}.run_logs s
                                 WHERE s.job_id = l.job_id AND s.group_id = l.group_id AND s.level = 'success'
                                   AND s.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)))::int AS bg_failed,
            (SELECT l.message FROM ${AP}.run_logs l
              WHERE l.job_id = 'jv-' || lower(o.request_no) AND l.meta->>'kind' = '${BG_FAIL_KIND}'
                AND l.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)
              ORDER BY l.created_at DESC LIMIT 1) AS bg_message,
            -- โพสต์ขึ้นแล้ว (มีลิงก์) แต่คอมเมนต์ข้อความเต็ม/ลิงก์สมัครใต้โพสต์ยังไม่ลง (ตัวโพสต์ลองแล้วไม่สำเร็จ)
            (SELECT count(DISTINCT p.group_id) FROM ${AP}.post_logs p
              WHERE p.job_id = 'jv-' || lower(o.request_no) AND COALESCE(p.post_link, '') <> ''
                AND COALESCE(TRIM(p.caption_comment), '') <> '' AND p.caption_commented_at IS NULL
                AND p.caption_comment_error IS NOT NULL
                AND p.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id))::int AS comment_missing,
            (SELECT p.caption_comment_error FROM ${AP}.post_logs p
              WHERE p.job_id = 'jv-' || lower(o.request_no) AND COALESCE(p.post_link, '') <> ''
                AND COALESCE(TRIM(p.caption_comment), '') <> '' AND p.caption_commented_at IS NULL
                AND p.caption_comment_error IS NOT NULL
                AND p.run_id IN (SELECT runs.run_id FROM runs WHERE runs.row_id = o.id)
              ORDER BY p.created_at DESC LIMIT 1) AS comment_error
       FROM o`,
    [`${AUTO_REJECT_PREFIX}%`],
  );
  const now = Date.now();
  const plan = [];
  for (const row of rows) {
    const fix = closedRowFix(row, now);
    if (fix) plan.push({ row, from: row.status, status: fix.status, note: fix.note });
  }
  return plan;
}

/**
 * ใบที่ปิดแล้วต้องเปลี่ยนเป็นอะไร (null = ตรงแล้ว / ยังตัดสินไม่ได้)
 * posted ที่บางกลุ่มใส่พื้นหลังสีไม่ได้ = posted เหมือนเดิม แต่โน้ตบอกจำนวนกลุ่มที่ไม่ได้โพสต์ + เหตุ (11 ธ.ค. 2569)
 * @param {{ status: string, runs: number, active: number, last_finished: string | Date | null, links: number, clicked: number,
 *           notes?: string | null, bg_failed?: number, bg_message?: string | null }} row
 */
export function closedRowFix(row, now = Date.now()) {
  const runs = Number(row.runs) || 0;
  const links = Number(row.links) || 0;
  const clicked = Number(row.clicked) || 0;
  if (runs === 0) return null;
  if (row.status === 'rejected') {
    return links > 0 ? { status: 'posted', note: `ตรวจซ้ำหลังตีกลับ: เจอโพสต์ในกลุ่มภายหลัง ${links} กลุ่ม` } : null;
  }
  if (row.status !== 'posted' || Number(row.active) > 0) return null;
  if (links > 0) return postedNoteFix(row, now);
  const last = row.last_finished ? new Date(row.last_finished).getTime() : 0;
  if (now - last < UNCONFIRMED_GRACE_MS) {
    // 11 ธ.ค. 2569 OPL6905114: ตัวเก็บคอมเมนต์จับลิงก์ได้ 11:43 → ใบขึ้น posted 11:44 → ตรวจแล้วเป็นโพสต์ของงานอื่น ล้างลิงก์ 11:45
    // ใบค้าง posted ทั้งที่ไม่มีโพสต์ของตัวเอง → กลับเป็นรอยืนยัน (ระบบยังหาต่อจนครบเวลา) ไม่ใช่รอ 24 ชม. แล้วค่อยตีกลับ
    if (clicked === 0) return null;
    const current = String(row.notes ?? '').trim();
    const ownNote = !current || current.startsWith(BG_PARTIAL_PREFIX) || current.startsWith(UNCONFIRMED_NOTE_PREFIX);
    return { status: 'in_progress', note: ownNote ? unconfirmedNote(clicked, last + UNCONFIRMED_GRACE_MS) : null };
  }
  const why = clicked > 0
    ? `กดโพสต์แล้ว ${clicked} กลุ่ม แต่หาโพสต์ในกลุ่มไม่เจอ (ลิงก์ที่จับได้ก่อนหน้าตรวจแล้วไม่ใช่โพสต์ของใบนี้)`
    : NO_GROUP_POSTED;
  return { status: 'rejected', note: `${AUTO_REJECT_PREFIX} ตรวจซ้ำแล้วไม่มีลิงก์โพสต์ของใบนี้สักกลุ่ม · ${why}` };
}

/**
 * โน้ตของใบที่โพสต์ได้ แต่มีบางอย่างไม่ครบ (11 ธ.ค. 2569):
 * - บางกลุ่มกดโพสต์แล้วยังหาโพสต์ไม่เจอ (รอยืนยันถึงเวลาเดียวกับตาราง / ครบเวลาแล้ว = ไม่ขึ้น)
 * - บางกลุ่มลองแล้วไม่สำเร็จ · บางกลุ่มไม่ได้ลองเพราะรอบหยุดก่อน (เช่นเครื่องเริ่มใหม่) — เจ้าของเลือก 11 ธ.ค. 2569 หลัง SQ6911002 โน้ตว่าง
 * - บางกลุ่มไม่ได้โพสต์เพราะใส่พื้นหลังสีไม่ได้
 * - โพสต์ขึ้นแล้วแต่คอมเมนต์ข้อความเต็ม/ลิงก์สมัครใต้โพสต์ยังไม่ลง (คนเห็นแค่รูปหรือข้อความสั้น)
 * "โพสต์ได้ X กลุ่ม" = กลุ่มที่มีลิงก์โพสต์ (นิยามเดียวกับ "สำเร็จ" ทั้งระบบ)
 * ภายหลังแก้ได้ครบ (คอมเมนต์ลงในรอบเก็บคอมเมนต์) = เขียน "โพสต์ได้ X กลุ่ม" ทับโน้ตเดิมของตัวนี้
 * ไม่ทับโน้ตที่ไม่ใช่ของตัวนี้ (เช่น phone-box / ตรวจซ้ำหลังตีกลับ)
 */
function postedNoteFix(row, now = Date.now()) {
  const bgFailed = Number(row.bg_failed) || 0;
  const commentMissing = Number(row.comment_missing) || 0;
  const linked = Number(row.linked_groups) || Number(row.links) || 0;
  const unconfirmed = Number(row.unconfirmed_groups) || 0;
  const failed = Number(row.failed_groups) || 0;
  const notTried = Math.max(0, (Number(row.planned) || 0) - (Number(row.attempted_groups) || 0));
  const until = row.last_finished ? new Date(row.last_finished).getTime() + UNCONFIRMED_GRACE_MS : null;
  const parts = [];
  if (unconfirmed) {
    parts.push(until && now >= until
      ? `ไม่ขึ้น ${unconfirmed} กลุ่ม: กดโพสต์แล้ว แต่โพสต์ไม่ขึ้นในกลุ่ม`
      : `รอยืนยัน ${unconfirmed} กลุ่ม: ${unconfirmedReason(until)}`);
  }
  if (failed) parts.push(`ไม่สำเร็จ ${failed} กลุ่ม: ${shortFailReason(row.fail_message)}`);
  if (notTried) parts.push(`ไม่ได้โพสต์ ${notTried} กลุ่ม: ${String(row.stop_reason ?? '').trim() || 'รอบจบก่อนถึงกลุ่มนี้'}`);
  if (bgFailed) parts.push(`ไม่ได้โพสต์ ${bgFailed} กลุ่ม ใส่พื้นหลังสีไม่ได้: ${bgFailWhy(row.bg_message)}`);
  if (commentMissing) {
    parts.push(`โพสต์ขึ้นแล้ว ${commentMissing} กลุ่ม แต่ยังไม่มีคอมเมนต์ข้อความเต็มและลิงก์สมัครใต้โพสต์: ${commentFailWhy(row.comment_error)}`);
  }
  const current = String(row.notes ?? '').trim();
  const ours = current.startsWith(BG_PARTIAL_PREFIX);
  if (!parts.length && !ours) return null;
  if (current && !ours) return null;
  const note = [`${BG_PARTIAL_PREFIX}${linked} กลุ่ม`, ...parts].join(' · ');
  return current === note ? null : { status: 'posted', note };
}

function jobIdOf(requestNo) {
  return `jv-${String(requestNo).toLowerCase()}`;
}

function lastFinishedMs(runs) {
  return Math.max(0, ...runs.map((r) => (r.finished_at ? new Date(r.finished_at).getTime() : 0)));
}

/** รอบโพสต์ของแถวนี้ ใหม่สุดก่อน */
function runsOfRow(rowsOf, AP, jobId, row) {
  return rowsOf(
    `SELECT q.run_id, q.status, q.error, q.finished_at FROM ${AP}.post_run_queue q
      WHERE q.created_at >= $2
        AND ($3::timestamptz IS NULL OR q.created_at < $3::timestamptz)
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(q.assignment_ids::jsonb) a
                      JOIN ${AP}.assignments asg ON asg.id = a
                     WHERE asg.job_ids ? $1)
      ORDER BY q.created_at DESC`,
    [jobId, row.created_at, row.next_at ?? null],
  );
}

/** ลิงก์โพสต์ (แถว post_logs ที่มีลิงก์) และจำนวนกลุ่มที่กดโพสต์สำเร็จ — เฉพาะรอบที่ให้มา */
async function evidenceOfRuns(rowsOf, AP, jobId, runIds) {
  if (!runIds.length) return { links: 0, clicked: 0 };
  const rows = await rowsOf(
    `SELECT (SELECT count(*) FROM ${AP}.post_logs
              WHERE job_id = $1 AND run_id = ANY($2::text[]) AND COALESCE(post_link, '') <> '') AS n,
            (SELECT count(DISTINCT group_id) FROM ${AP}.run_logs
              WHERE job_id = $1 AND run_id = ANY($2::text[]) AND level = 'success') AS clicked`,
    [jobId, runIds],
  );
  return { links: Number(rows[0]?.n ?? 0), clicked: Number(rows[0]?.clicked ?? 0) };
}

/** เปลี่ยนเฉพาะแถวที่สถานะยังเป็น from (มีคนแก้ใน Jarvis ระหว่างนี้ = ไม่ทับ) */
async function setRowStatus(rowsOf, rowId, from, status, note) {
  const changed = await rowsOf(
    `UPDATE "jarvis_rm".job_posting_requests
        SET status = $2, notes = COALESCE($3, notes), updated_at = now()
      WHERE id::text = $1 AND status = $4
      RETURNING id`,
    [rowId, status, note, from],
  );
  return changed.length > 0;
}

/**
 * เหตุที่ใบนี้โพสต์ไม่ได้สักกลุ่ม ให้คนสั่งอ่านใน Jarvis
 * @param {{ status: string, error: string | null }} latestRun รอบล่าสุดของใบนี้
 * @param {{ group_id: string | null, group_name?: string | null, level: string, message: string | null }[]} attempts ล่าสุดก่อน
 */
export function postRoundFailureReason(latestRun, attempts) {
  if (latestRun.status === 'cancelled') return 'รอบโพสต์ถูกยกเลิก';
  const parts = [];
  if (latestRun.status === 'failed') {
    const err = String(latestRun.error ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    // ข้อความ error ดิบของเครื่องห้ามขึ้นใบ Jarvis ตรง ๆ: มีที่อยู่ฐาน/IP ภายใน (11 ธ.ค. 2569 "connect ETIMEDOUT <ip>:5432")
    const why = /WORKER_POST_JOB_MAX_MS|stale_running/i.test(err)
      ? 'ใช้เวลานานเกินกำหนด เครื่องหยุดงานนี้'
      : /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|Connection terminated|connect(?:ion)? timeout/i.test(err)
        ? 'เครื่องโพสต์ต่อเครือข่ายไม่ได้ชั่วคราว สั่งใหม่ได้'
        : err.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'ไม่ทราบสาเหตุ';
    parts.push(`รอบโพสต์หยุดก่อนจบ (${why})`);
  }
  const failed = new Map();
  for (const a of attempts) {
    if (a.level === 'success' || !a.group_id || failed.has(a.group_id)) continue;
    const bg = a.kind === BG_FAIL_KIND;
    failed.set(a.group_id, {
      name: a.group_name || a.group_id,
      bg,
      msg: bg ? `${BG_FAIL_PREFIX} ${bgFailWhy(a.message)}` : String(a.message ?? 'โพสต์ไม่สำเร็จ').replace(/\s+/g, ' ').slice(0, 160),
    });
  }
  // ทุกกลุ่มไม่ได้โพสต์เพราะพื้นหลังสี = บอกเหตุตรง ๆ ประโยคเดียว (คำเดียวกับ run_logs)
  const all = [...failed.values()];
  if (all.length && all.every((f) => f.bg) && !parts.length) {
    return `${all[0].msg}${all.length > 1 ? ` (ทั้ง ${all.length} กลุ่ม)` : ''}`;
  }
  if (failed.size) {
    const lines = [...failed.values()].slice(0, 3).map((f) => `${f.name}: ${f.msg}`);
    const more = failed.size > 3 ? ` และอีก ${failed.size - 3} กลุ่ม` : '';
    parts.push(`ไม่สำเร็จ ${failed.size} กลุ่ม · ${lines.join(' · ')}${more}`);
  }
  return parts.length ? parts.join(' · ') : NO_GROUP_POSTED;
}
