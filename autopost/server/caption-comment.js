/**
 * ═══ โพสต์รูปอย่างเดียว แล้วคอมเมนต์แคปชันใต้โพสต์ตัวเอง (เจ้าของ 29 พ.ย. 2569) ═══
 * ทดลองทีละบัญชี: users.caption_in_comment = true (เปิดจากหน้าตั้งค่าบัญชี) · เป้าหมาย "คนเห็นและสนใจมากขึ้น"
 *
 * - ตอนโพสต์: งานมีรูป + มีแคปชัน + แนบรูปได้ → โพสต์แค่รูป เก็บแคปชันไว้ที่ post_logs.caption_comment
 *   โพสต์ขึ้นกลุ่มทันที (อนุมัติแล้ว) = คอมเมนต์แคปชันต่อเลย
 * - โพสต์รอแอดมินอนุมัติ = Facebook ยังไม่ให้คอมเมนต์ → รอบเก็บคอมเมนต์ที่เปิดโพสต์ได้แล้วเป็นคนคอมเมนต์ให้
 * - กดส่งคอมเมนต์แล้ว = จดว่าคอมเมนต์แล้วเสมอ (ไม่ลองซ้ำ กันแคปชันซ้ำสองอันใต้โพสต์)
 *   หาช่องคอมเมนต์ไม่เจอ = จดเหตุไว้ รอบหน้าลองใหม่ (ไม่เกิน 14 วันหลังโพสต์)
 * - งานไม่มีรูป / แนบรูปไม่ได้ = โพสต์แบบเดิม (มีแคปชันในโพสต์) — โพสต์ว่างไม่ได้
 */

const PENDING_DAYS = 14;

let columnsReady = false;

/**
 * เพิ่มคอลัมน์ (เพิ่มอย่างเดียว) · ตาราง users/post_logs หน้าเว็บอ่านอยู่ จึงรอล็อกไม่เกิน 3 วิ ไม่ต่อคิวยาว
 * @param {{ getPool: () => import('pg').Pool }} db
 */
async function ensureCaptionCommentColumns(db) {
  if (columnsReady) return true;
  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '3s'`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS caption_in_comment BOOLEAN NOT NULL DEFAULT false`);
    await client.query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS caption_comment TEXT`);
    await client.query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS caption_commented_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS caption_comment_error TEXT`);
    await client.query('COMMIT');
    columnsReady = true;
    return true;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** บัญชีนี้ทดลองแคปชันในคอมเมนต์ไหม (ค่าจากแถว users · ยังไม่มีคอลัมน์ = ไม่) */
function captionInCommentOn(user) {
  return user?.caption_in_comment === true || user?.caption_in_comment === 't';
}

/**
 * แยกแคปชันออกจากโพสต์: คืน { postText, commentText }
 * ใช้ได้เมื่อเปิดสวิตช์ + แนบรูปได้ + มีแคปชัน · ไม่งั้นโพสต์แบบเดิม
 */
function splitCaption({ enabled, imageAttached, caption, shortText }) {
  const text = String(caption || '');
  const short = String(shortText || '').trim();
  // ใบสั่ง "ข้อความสั้น + คอมเมนต์" จาก Jarvis (8 ธ.ค. 2569) = ข้อความสั้นในโพสต์ (มีรูปหรือไม่ก็ได้) แคปชันเต็มไปคอมเมนต์
  if (enabled && short && text.trim()) return { postText: short, commentText: text };
  if (!enabled || !imageAttached || !text.trim()) return { postText: text, commentText: '' };
  return { postText: '', commentText: text };
}

/** แคปชันที่ยังไม่ได้คอมเมนต์ของโพสต์นี้ · ไม่มี/คอมเมนต์แล้ว/เกิน 14 วัน = null */
async function pendingCaptionComment(db, postLogId) {
  if (!postLogId) return null;
  try {
    const { rows } = await db.query(
      `SELECT caption_comment FROM post_logs
        WHERE id = $1 AND caption_comment IS NOT NULL AND TRIM(caption_comment) <> ''
          AND caption_commented_at IS NULL AND created_at > now() - interval '${PENDING_DAYS} days'`,
      [postLogId]
    );
    return rows[0]?.caption_comment || null;
  } catch (e) {
    if (e?.code === '42703') return null; // ยังไม่มีคอลัมน์ = ยังไม่เคยเปิดใช้
    throw e;
  }
}

/**
 * จดผลคอมเมนต์แคปชัน · posted = กดส่งแล้ว (จดว่าคอมเมนต์แล้ว ไม่ลองซ้ำ) · ไม่งั้นจดเหตุไว้ รอบหน้าลองใหม่
 * @param {{ query: Function }} db
 * @param {{ postLogId?: string, match?: { userId: string, groupId: string, jobId?: string|null } }} where
 */
async function markCaptionComment(db, where, { posted, note }) {
  const set = posted ? `caption_commented_at = now(), caption_comment_error = $1` : `caption_comment_error = $1`;
  const text = note ? String(note).slice(0, 300) : null;
  if (where.postLogId) {
    await db.query(`UPDATE post_logs SET ${set} WHERE id = $2 AND caption_commented_at IS NULL`, [text, String(where.postLogId)]);
    return;
  }
  const m = where.match;
  if (!m?.userId || !m?.groupId) return;
  // แถวที่เพิ่งบันทึกตอนโพสต์ (ตัวโพสต์ไม่รู้ id ของแถว) — ล่าสุดของบัญชี+กลุ่ม+งานนี้ ภายใน 2 ชม.
  await db.query(
    `UPDATE post_logs SET ${set}
      WHERE id = (
        SELECT id FROM post_logs
         WHERE user_id = $2 AND group_id = $3 AND COALESCE(job_id, '') = COALESCE($4, '')
           AND caption_comment IS NOT NULL AND caption_commented_at IS NULL
           AND created_at > now() - interval '2 hours'
         ORDER BY created_at DESC LIMIT 1)`,
    [text, String(m.userId), String(m.groupId), m.jobId ?? null]
  );
}

/** แถว post_logs ที่เพิ่งบันทึกของโพสต์รูปอย่างเดียว (บัญชี+กลุ่ม+งาน ภายใน 2 ชม.) — รู้ลิงก์/สถานะเพื่อคอมเมนต์ต่อทันที */
async function latestCaptionPost(db, { userId, groupId, jobId }) {
  if (!userId || !groupId) return null;
  const { rows } = await db.query(
    `SELECT id, post_link, post_status, caption_comment FROM post_logs
      WHERE user_id = $1 AND group_id = $2 AND COALESCE(job_id, '') = COALESCE($3, '')
        AND caption_comment IS NOT NULL AND caption_commented_at IS NULL
        AND created_at > now() - interval '2 hours'
      ORDER BY created_at DESC LIMIT 1`,
    [String(userId), String(groupId), jobId ?? null]
  );
  return rows[0] || null;
}

module.exports = {
  PENDING_DAYS,
  ensureCaptionCommentColumns,
  captionInCommentOn,
  splitCaption,
  pendingCaptionComment,
  markCaptionComment,
  latestCaptionPost,
};
