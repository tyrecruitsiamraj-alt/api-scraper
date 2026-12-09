/**
 * รูปแนบโพสต์จาก Jarvis (เจ้าของ Jarvis 17 พ.ย. 2569 "คนอยากโพสต์พร้อมรูป")
 *
 * Jarvis ส่ง job_snapshot.image_url = ลิงก์รูปบนเว็บ Jarvis (`/api/public/post-image?id=<uuid>`) มากับใบสั่งแบบ "ข้อความ + รูป"
 * ระบบนี้เก็บลิงก์ไว้ที่ jobs.image_ref แล้ว worker ดาวน์โหลดตอนโพสต์ (resolveJobImage)
 * รับเฉพาะ https + โฮสต์ที่อนุญาต (ค่าเริ่ม jarvis.siamrajathanee.dev · เพิ่มได้ที่ JARVIS_IMAGE_HOSTS คั่นด้วย ,)
 * ห้ามโพสต์ข้อความล้วนแทนเมื่อใบสั่งบอกว่ามีรูป — รูปมาไม่ได้ = งานล้ม ให้คนเห็น
 *
 * ไฟล์ CJS ไม่มี dependency — เทสต์ได้ด้วย node --test
 */

const DEFAULT_HOSTS = ['jarvis.siamrajathanee.dev'];
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function allowedHosts(env = process.env) {
  const extra = String(env.JARVIS_IMAGE_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([...DEFAULT_HOSTS, ...extra])];
}

/** ลิงก์รูปจาก Jarvis ที่ใช้ได้ หรือ null (ไม่ใช่ https / โฮสต์ไม่อนุญาต / รูปแบบผิด) */
function jarvisImageUrl(raw, env = process.env) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (!allowedHosts(env).includes(u.hostname.toLowerCase())) return null;
  if (u.pathname !== '/api/public/post-image' || !ID.test(u.searchParams.get('id') || '')) return null;
  return u.toString();
}

/** แบบโพสต์จาก Jarvis โพสต์ได้ไหม — คืนปัญหาเป็นภาษาคน หรือ null */
function postModeIssue(postMode, imageUrl) {
  const mode = String(postMode || 'caption_only');
  if (mode === 'caption_only') return null;
  if (mode === 'caption_image') return imageUrl ? null : 'ใบสั่งแบบ "ข้อความ + รูป" ยังไม่ได้แนบรูปใน Jarvis';
  if (mode === 'image_only') return imageUrl ? null : 'ใบสั่งแบบ "รูปอย่างเดียว" ยังไม่ได้แนบรูปใน Jarvis';
  // ข้อความสั้น + คอมเมนต์ (Jarvis 8 ธ.ค. 2569) — แนบรูปหรือไม่ก็ได้
  if (mode === 'short_comment') return null;
  // รูป + คอมเมนต์ (Jarvis 8 ธ.ค. 2569) — โพสต์แค่รูป แคปชันเต็มไปคอมเมนต์แรก ⇒ ต้องมีรูป
  if (mode === 'image_comment') return imageUrl ? null : 'ใบสั่งแบบ "รูป + คอมเมนต์" ยังไม่ได้แนบรูปใน Jarvis';
  // ข้อความสั้นอย่างเดียว (Jarvis 8 ธ.ค. 2569) — แนบรูปหรือไม่ก็ได้
  if (mode === 'short_only') return null;
  return `ไม่รู้จักแบบโพสต์ "${mode}"`;
}

/** image_ref ที่จะเก็บที่ jobs — มีรูปเฉพาะแบบ "ข้อความ + รูป" / "รูปอย่างเดียว" / "ข้อความสั้น + คอมเมนต์" ที่แนบรูป */
function imageRefFor(postMode, imageUrl) {
  const mode = String(postMode || '');
  return (mode === 'caption_image' || mode === 'image_only' || mode === 'short_comment' || mode === 'image_comment' || mode === 'short_only') && imageUrl
    ? imageUrl
    : null;
}

/** "รูป + คอมเมนต์" (Jarvis 8 ธ.ค. 2569) = ใบสั่งบอกเองว่าแคปชันไปคอมเมนต์ ไม่ต้องเปิดสวิตช์บัญชี (jobs.caption_to_comment) */
function captionToCommentFor(postMode) {
  return String(postMode || '') === 'image_comment';
}

/**
 * แบบที่ตัวโพสต์ไม่มีลิงก์สมัคร = ไม่เก็บ apply_link/group_links ที่งาน (worker จะได้ไม่ต่อท้ายลิงก์ให้)
 * - "รูปอย่างเดียว" ไม่มีข้อความ
 * - "ข้อความสั้นอย่างเดียว" (Jarvis 8 ธ.ค. 2569) ≤130 ตัว คนโทรเบอร์ในข้อความ — ต่อลิงก์ท้าย = เกิน 130
 */
function noApplyLink(postMode) {
  const mode = String(postMode || '');
  return mode === 'image_only' || mode === 'short_only';
}

/**
 * "ข้อความสั้น + คอมเมนต์" (Jarvis 8 ธ.ค. 2569 · post_mode = short_comment) — ข้อความสั้นจาก Jarvis (job_snapshot.short_text)
 * อยู่ในตัวโพสต์ (มีรูปหรือไม่ก็ได้) · แคปชันเต็ม + ลิงก์สมัครไปคอมเมนต์แรก · ไม่ใช่แบบนี้ / ไม่มีข้อความ = null
 */
const SHORT_TEXT_MAX = 130;
function shortTextFor(postMode, shortText) {
  if (String(postMode || '') !== 'short_comment') return null;
  const t = typeof shortText === 'string' ? shortText.trim() : '';
  return t ? t.slice(0, SHORT_TEXT_MAX) : null;
}

/**
 * พื้นหลังสีของโพสต์ข้อความสั้น (Jarvis 9 ธ.ค. 2569 เจ้าของ "โพสต์แบบไม่เกิน 130 ตัวอักษรแล้วเอาข้อมูลเต็มไปไว้ในคอมเม้น" + คลิปพื้นแดง)
 * job_snapshot.post_bg = ลำดับพื้นหลังในหน้าสร้างโพสต์ Facebook 1–8 (1 ม่วงทึบ · 2 แดงทึบ · 3 ดำทึบ · 4 ไล่สีแดงฟ้า ...)
 * ใช้ได้เฉพาะแบบข้อความสั้น (short_comment · short_only) ที่ไม่แนบรูป — Facebook ไม่ให้ใส่พื้นหลังกับโพสต์ที่มีรูป · อื่น ๆ = null
 */
const POST_BG_MAX = 8;
function postBgFor(postMode, postBg, imageUrl) {
  const mode = String(postMode || '');
  if (mode !== 'short_comment' && mode !== 'short_only') return null;
  if (imageUrl) return null;
  const n = Number(postBg);
  return Number.isInteger(n) && n >= 1 && n <= POST_BG_MAX ? n : null;
}

/** "รูปอย่างเดียว" = โพสต์แค่รูป ไม่มีข้อความ ไม่ตรวจข้อความ ไม่แทน/ต่อท้ายลิงก์สมัคร */
function isImageOnly(postMode) {
  return String(postMode || '') === 'image_only';
}

/**
 * ข้อความที่ใช้หาลิงก์โพสต์ของงานนี้ในกลุ่มภายหลัง (Jarvis 8 ธ.ค. 2569 · ลองโพสต์จริงแล้วหาลิงก์ไม่เจอ)
 * ต้องเทียบกับข้อความที่อยู่ในตัวโพสต์จริง:
 * - "ข้อความสั้น + คอมเมนต์" ในโพสต์มีแค่ข้อความสั้น (jobs.post_text) แคปชันเต็มอยู่คอมเมนต์ → เทียบข้อความสั้น
 * - "รูปอย่างเดียว" (jobs.caption ว่าง + มีรูป) / "รูป + คอมเมนต์" (jobs.caption_to_comment) ไม่มีข้อความให้เทียบ → imageOnly = true
 *   ตัวหาลิงก์จะหยิบได้ก็ต่อเมื่อหน้าโพสต์ของบัญชีนี้ในกลุ่มนั้นเหลือโพสต์ที่ยังไม่มีแถวไหนใช้แค่โพสต์เดียว
 * - แบบอื่น → แคปชันเต็มเหมือนเดิม
 */
function linkMatchHint(job) {
  // "รูป + คอมเมนต์" ตัวโพสต์มีแค่รูป แคปชันอยู่คอมเมนต์ → หาแบบรูปอย่างเดียว
  const toComment = job?.caption_to_comment === true || job?.caption_to_comment === 'true';
  const caption = toComment ? '' : String(job?.caption || '').trim();
  const postText = String(job?.post_text || '').trim();
  const imageOnly = !caption && !postText && Boolean(String(job?.image_ref || '').trim());
  return { caption: postText || caption, imageOnly };
}

module.exports = { jarvisImageUrl, postModeIssue, imageRefFor, isImageOnly, shortTextFor, postBgFor, captionToCommentFor, noApplyLink, linkMatchHint, allowedHosts };
