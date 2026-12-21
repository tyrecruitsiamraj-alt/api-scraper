/**
 * เก็บเบอร์จาก Comment — เปิด Chrome เห็นหน้าต่าง ใช้โปรไฟล์ถาวรเดียวกับตอนโพสต์ (ตั้งแต่ 10 พ.ย. 2569)
 */
import { test } from './humanBrowser.fixture';
import * as fs from 'fs';
import {
  loadDynamicConfig,
  facebookLogin,
  buildExcludedPhoneSet,
  filterPhonesForCollect,
  normalizeThaiPhoneDigits,
  runLog,
  safePageWait,
  scrapeCommentsAndPhones,
  replyToComment,
  findMyPostLink,
} from '../src/helpers';
import { readContentTab } from '../src/helpers/contentTabs';
import { commentCaptionOnPost } from '../src/helpers/commentCaption';
import type { ContentTabRead } from '../src/helpers/contentTabs';
import type { Page } from '@playwright/test';

/* eslint-disable @typescript-eslint/no-var-requires */
// ผู้สนใจจากคอมเมนต์: เขียนลง DB ตรง (worker มี DATABASE_URL) — ดู server/comment-leads.js
const commentLeads = require('../server/comment-leads');
const leadsDb = process.env.DATABASE_URL ? require('../server/db') : null;
const captionComment = require('../server/caption-comment');
const postBoost = require('../server/post-boost');
const contentStatus = require('../server/post-content-status');
const postEngagement = require('../server/post-engagement');
const groupPostLink = require('../server/group-post-link') as {
  postLinkVerdict: (postText: string, ourText: string) => 'ours' | 'other' | 'unknown';
  applyPaths: (text: string) => Set<string>;
  openedPostCheck: (currentUrl: string, postLink: string, gID: string) => 'same' | 'left' | 'unknown';
};
/**
 * เช็กแท็บ "เนื้อหาของคุณ" ได้กี่กลุ่มต่อรอบ (เจ้าของ 12 พ.ย. 2569: อยากรู้ปฏิเสธแล้ว/ลบออกแล้ว แต่ไม่ให้บัญชีโดนจำกัดเพิ่ม)
 * พ่วงไปกับรอบเก็บคอมเมนต์ที่ล็อกอินอยู่แล้ว ไม่เปิดรอบ Facebook ใหม่ · 0 = ปิด
 */
/**
 * ข้อความโพสต์ไว้ตัดสินว่าเป็นของงานนี้ไหม (`postLinkVerdict`)
 * 17 พ.ย. 2569 ตรวจย้อนหลังพลาดโพสต์ สวก. (OPL6911041): Facebook พับประกาศยาวไว้หลัง "ดูเพิ่มเติม" ลิงก์สมัครท้ายโพสต์จึงไม่อยู่ในข้อความ
 * → ตัดสินไม่ได้ (unknown) แล้วปล่อยผ่าน · ตอนนี้กด "ดูเพิ่มเติม" ในโพสต์ก่อน (กดแค่ขยายข้อความ ไม่ไปหน้าอื่น)
 * และอ่านลิงก์ในโพสต์ด้วย (Facebook ห่อเป็น l.facebook.com/l.php?u=…) — ได้ลิงก์สมัครแม้ข้อความยังถูกตัด
 */
/** ลิงก์ของ Facebook (l.facebook.com/l.php?u=…) → ลิงก์จริง */
const unwrapFbLinks = (hrefs: string[]) =>
  hrefs.map((h) => {
    try {
      const u = new URL(h, 'https://www.facebook.com');
      return u.hostname.startsWith('l.facebook.com') ? u.searchParams.get('u') || '' : h;
    } catch {
      return h;
    }
  });

/**
 * 18 พ.ย. 2569 ตรวจย้อนหลัง 141 โพสต์ "ไม่เห็นลิงก์สมัคร" ทุกโพสต์ (อ่านข้อความได้ 1,400–1,800 ตัว) — กล่อง article แรกอาจไม่ใช่ตัวโพสต์
 * → คืนทั้งข้อความกล่องแรก (ใช้ตัดสินได้ทั้งของเรา/ของงานอื่น) และข้อความ+ลิงก์ทั้งหน้า (ใช้ยืนยันว่า "ของเรา" เท่านั้น
 *   เพราะคอมเมนต์อาจมีลิงก์งานอื่น — ห้ามใช้ล้างลิงก์) + ข้อมูลไว้ดูว่าอ่านอะไรมา
 */
/** หน้าต่างโพสต์ที่ซ้อนบนฟีดกลุ่ม (dialog ที่มีช่องความคิดเห็น) — ตัวเดียวกับที่ตัวอ่านยอดไลก์/คอมเมนต์ใช้ */
const POST_DIALOG = '[role="dialog"]:has([aria-label*="ความคิดเห็น"], [aria-label*="comment" i])';
const COMMENT_NODES =
  '[aria-label^="ความคิดเห็นจาก"], [aria-label^="ความคิดเห็นโดย"], [aria-label^="Comment by" i], [aria-label^="Comment from" i], [aria-label^="ตอบกลับ"], [aria-label^="Reply by" i]';

/**
 * 20 พ.ย. 2569: ลิงก์โพสต์เปิดเป็นหน้าต่างซ้อนบนฟีดกลุ่ม แต่ตัวนี้เคยอ่านกล่องแรกของ [role="main"] = โพสต์คนอื่นในฟีดด้านหลัง
 * (ตรวจไม่ได้ 512 ครั้งใน 3 วัน ข้อความที่อ่านเป็น "ขออนุญาตฝาก CV ครับ" ซ้ำกัน 5 โพสต์ของเรา)
 * → มีหน้าต่างโพสต์ = อ่านในหน้าต่างนั้น: ตัวโพสต์ = หน้าต่างตัดคอมเมนต์ออก · ทั้งหน้าต่าง (มีคอมเมนต์) ใช้ยืนยัน "ของเรา" เท่านั้น
 *   ไม่มีหน้าต่าง = หน้าโพสต์เดี่ยว อ่านกล่องแรกของเนื้อหาหลักแบบเดิม
 */
async function readPostForVerdict(page: Page): Promise<{ article: string; whole: string; diag: Record<string, unknown> }> {
  const dialog = page.locator(POST_DIALOG).first();
  const inDialog = await dialog.isVisible({ timeout: 1500 }).catch(() => false);
  const main = inDialog ? dialog : page.locator('[role="main"]').first();
  const article = inDialog ? dialog : page.locator('[role="main"] [role="article"]').first();
  const more = article.locator('div[role="button"]:text-is("ดูเพิ่มเติม"), div[role="button"]:text-is("See more")').first();
  const moreShown = await more.isVisible({ timeout: 1500 }).catch(() => false);
  if (moreShown) await more.click({ timeout: 3000 }).catch(() => {});
  const mainText = await main.innerText({ timeout: 5000 }).catch(() => '');
  const mainHrefs = unwrapFbLinks(await main.locator('a[href]').evaluateAll((as) => as.map((a) => a.getAttribute('href') || '')).catch(() => [] as string[]));
  let articleText = '';
  let articleHrefsRaw: string[] = [];
  if (inDialog) {
    const body = await dialog
      .evaluate((root, commentSel) => {
        const clone = root.cloneNode(true) as HTMLElement;
        clone.querySelectorAll(commentSel).forEach((n) => n.remove());
        return { text: clone.textContent || '', hrefs: Array.from(clone.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') || '') };
      }, COMMENT_NODES)
      .catch(() => ({ text: '', hrefs: [] as string[] }));
    articleText = body.text;
    articleHrefsRaw = body.hrefs;
  } else {
    articleText = await article.innerText({ timeout: 5000 }).catch(() => '');
    articleHrefsRaw = await article.locator('a[href]').evaluateAll((as) => as.map((a) => a.getAttribute('href') || '')).catch(() => [] as string[]);
  }
  const articleHrefs = unwrapFbLinks(articleHrefsRaw);
  const articleAll = [articleText || mainText, ...articleHrefs].filter(Boolean).join('\n');
  const whole = [mainText, ...mainHrefs].filter(Boolean).join('\n');
  return {
    article: articleAll,
    whole,
    diag: {
      in_dialog: inDialog,
      more_clicked: moreShown,
      article_len: articleText.length,
      main_len: mainText.length,
      article_hrefs: articleHrefs.length,
      main_hrefs: mainHrefs.length,
      // หัวข้อความ (ตัวโพสต์อยู่ต้นกล่อง) — เดิมเก็บท้ายข้อความ ดูไม่ออกว่าเป็นโพสต์ไหน
      article_head: articleText.replace(/\s+/g, ' ').slice(0, 160),
      apply_in_main: [...groupPostLink.applyPaths(whole)].slice(0, 5),
    },
  };
}

const CONTENT_CHECK_MAX_GROUPS = Math.max(0, Math.min(20, Number(process.env.CONTENT_CHECK_MAX_GROUPS ?? 5)));
const TAB_LABEL: Record<string, string> = { posted: 'เผยแพร่แล้ว', pending: 'รอดำเนินการ', declined: 'ปฏิเสธแล้ว', removed: 'ลบออกแล้ว' };
/** หน้าโพสต์ที่เปิดไม่ได้แล้ว (โพสต์ของบัญชีเอง = ถูกลบหรือถูกซ่อน) */
const POST_UNAVAILABLE = /เนื้อหานี้ไม่พร้อมใช้งาน|this content isn.?t available/i;
/** ตอบคอมเมนต์ต่อรอบเก็บ (ทุกโพสต์รวมกัน) — ตอบเยอะเกิน Facebook มองว่าเป็นสแปม; 0 = ไม่ตอบ */
const AUTO_REPLY_MAX_PER_RUN = Math.max(0, Math.min(50, Number(process.env.AUTO_REPLY_MAX_PER_RUN ?? 10)));

type CollectPlan = {
  user_id: string;
  posts: Array<{
    post_log_id: string;
    /** ว่าง = ตอนโพสต์หาลิงก์ไม่เจอ ให้หาใหม่จาก group_id */
    post_link: string;
    /** สถานะใน post_logs ตอนสร้างรอบ (รออนุมัติ = เช็กแท็บก่อนเก็บคอมเมนต์) */
    post_status?: string;
    group_id?: string;
    /** ข้อความประกาศของงาน (ส่งมาเฉพาะโพสต์ที่ยังไม่มีลิงก์) */
    caption?: string;
    /** ลิงก์ที่แถวอื่นใช้แล้วในกลุ่มนี้ ห้ามหยิบซ้ำ */
    known_links?: string[];
    /** ใบสั่งจาก Jarvis: ข้อความ + ลิงก์สมัครของงาน — โพสต์ที่มีลิงก์สมัครของงานอื่น = ลิงก์ผิด (17 พ.ย. 2569) */
    own_apply_text?: string;
    /** ใบสั่ง "รูปอย่างเดียว" จาก Jarvis — ไม่มีข้อความให้เทียบตอนหาลิงก์ (8 ธ.ค. 2569) */
    image_only?: boolean;
    /**
     * โพสต์ของบัญชีที่ถูกพัก ส่งมาให้บัญชีนี้นับยอดแทน (21 ธ.ค. 2569) — อ่านอย่างเดียว:
     * ไม่คอมเมนต์ ไม่ตอบ ไม่เม้นดัน ไม่เปลี่ยนสถานะ/ล้างลิงก์ เพราะบัญชีนี้ไม่ใช่เจ้าของโพสต์
     * (แท็บ "เนื้อหาของคุณ" ของบัญชีนี้ไม่มีโพสต์นั้น · เปิดไม่เห็น = บัญชีนี้มองไม่เห็น ไม่ใช่ถูกลบ)
     */
    count_only?: boolean;
    job_id?: string;
    job_title?: string;
    owner?: string;
    company?: string;
    poster_name?: string;
    group_name?: string;
    posted_date_bangkok?: string;
    created_at?: string;
  }>;
};

function readPlan(): CollectPlan {
  const p = process.env.COLLECT_PLAN_PATH || '';
  if (!p || !fs.existsSync(p)) {
    throw new Error(`COLLECT_PLAN_PATH missing or file not found: ${p}`);
  }
  const raw = fs.readFileSync(p, 'utf8');
  return JSON.parse(raw) as CollectPlan;
}

async function patchFoundLink(postLogId: string, body: { post_link: string; post_status: string }): Promise<void> {
  const base = (process.env.RUN_LOG_API_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.COLLECT_PATCH_TOKEN) headers['x-collect-token'] = process.env.COLLECT_PATCH_TOKEN;
  if (process.env.COLLECT_WORKER_TOKEN) headers['x-worker-token'] = process.env.COLLECT_WORKER_TOKEN;
  const res = await fetch(`${base}/api/post-logs/${encodeURIComponent(postLogId)}/found-link`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`found-link ${res.status}: ${await res.text()}`);
}

async function patchContentStatus(postLogId: string, body: { post_status: string; post_link: string }): Promise<{ from?: string; to?: string | null }> {
  if (leadsDb) return leadsDb.updatePostLogContentStatus(postLogId, body.post_status, body.post_link);
  const base = (process.env.RUN_LOG_API_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.COLLECT_PATCH_TOKEN) headers['x-collect-token'] = process.env.COLLECT_PATCH_TOKEN;
  if (process.env.COLLECT_WORKER_TOKEN) headers['x-worker-token'] = process.env.COLLECT_WORKER_TOKEN;
  const res = await fetch(`${base}/api/post-logs/${encodeURIComponent(postLogId)}/content-status`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`content-status ${res.status}: ${await res.text()}`);
  return res.json();
}

async function patchCollectResult(
  postLogId: string,
  body: { comment_count: number; customer_phone: string; reactions?: number; shares?: number }
): Promise<void> {
  if (leadsDb) return leadsDb.updatePostLogCollectResult(postLogId, body.comment_count, body.customer_phone, body.reactions, body.shares);
  const base = (process.env.RUN_LOG_API_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const token = process.env.COLLECT_PATCH_TOKEN || '';
  const workerToken = process.env.COLLECT_WORKER_TOKEN || '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['x-collect-token'] = token;
  if (workerToken) headers['x-worker-token'] = workerToken;
  const res = await fetch(`${base}/api/post-logs/${encodeURIComponent(postLogId)}/collect-result`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`collect-result ${res.status}: ${t}`);
  }
}

test('collectComments', async ({ page }) => {
  test.setTimeout(90 * 60 * 1000);
  const plan = readPlan();
  if (process.env.COLLECT_USE_HEADED === '1') {
    await runLog({
      level: 'info',
      message: 'เปิด Chrome ของบัญชีนี้ (เห็นหน้าต่าง ใช้โปรไฟล์เดียวกับตอนโพสต์)',
      user_id: plan.user_id,
    });
  } else {
    await runLog({
      level: 'info',
      message: 'โหมดไม่โชว์หน้าต่าง (พบ session ใน .auth แล้ว)',
      user_id: plan.user_id,
    });
  }
  const config = await loadDynamicConfig();
  const user = config.users.find((u) => String(u.id) === String(plan.user_id));
  if (!user) {
    await runLog({ level: 'error', message: `ไม่พบ user ${plan.user_id} ใน config`, user_id: plan.user_id });
    throw new Error(`User not found: ${plan.user_id}`);
  }
  if (!user.email || !user.password) {
    await runLog({
      level: 'error',
      message: `User ${user.id} ไม่มี email/password (DB หรือ USER_*_EMAIL/PASSWORD)`,
      user_id: user.id,
    });
    throw new Error('Missing Facebook credentials for user');
  }

  await runLog({
    level: 'info',
    message: `เริ่มเก็บ Comment ${plan.posts.length} โพสต์ — ${user.poster_name || user.name || user.id}`,
    user_id: user.id,
  });

  let active = await facebookLogin(page, user.email, user.password, {
    userLabel: user.name || user.id,
    sessionKey: String(user.env_key || user.id || user.email || 'default'),
  });
  const excludedPhones = buildExcludedPhoneSet((user as { contact_phone?: string }).contact_phone);
  if (leadsDb) await commentLeads.ensureCommentLeadsTable(leadsDb).catch(() => {});
  let repliesLeft = AUTO_REPLY_MAX_PER_RUN;
  const leadTotals = { saved: 0, replied: 0, needsHuman: 0 };
  const pendingByPost = new Map<
    string,
    { commentCount: number; phones: string[]; reactions: number; shares: number; item: CollectPlan['posts'][number] }
  >();
  const CUSTOMER_PHONE_MAX_LEN = Math.min(2000, Math.max(100, Number(process.env.COLLECT_CUSTOMER_PHONE_MAX_LEN) || 2000));

  // แท็บ "เนื้อหาของคุณ" ที่เปิดแล้วในรอบนี้ (กลุ่ม:แท็บ) — หลายโพสต์ในกลุ่มเดียวกันเปิดครั้งเดียว
  const tabCache = new Map<string, ContentTabRead>();
  const checkedGroups = new Set<string>();
  /** ไม่ทับยอดคอมเมนต์ของโพสต์ที่ยังรอ/ถูกปฏิเสธ/ถูกลบ (ยอดเดิมตอนเผยแพร่อยู่ต้องไม่หายเป็น 0) */
  const noCollectResult = new Set<string>();
  /**
   * เปิดแท็บตามลำดับจนเจอโพสต์นี้ แล้วบันทึกสถานะ · คืนสถานะที่เจอ, null = ไม่เจอในแท็บไหน, 'skipped' = เกินโควตากลุ่มรอบนี้
   */
  const checkContentStatus = async (item: CollectPlan['posts'][number], order: string[], idxLabel: string): Promise<string | null> => {
    const gid = String(item.group_id || '').trim();
    if (!gid || CONTENT_CHECK_MAX_GROUPS === 0) return 'skipped';
    if (!checkedGroups.has(gid) && checkedGroups.size >= CONTENT_CHECK_MAX_GROUPS) return 'skipped';
    checkedGroups.add(gid);
    const takenIds = (item.known_links || []).map((l) => contentStatus.postIdOf(l)).filter(Boolean);
    const reads: ContentTabRead[] = [];
    let found: { tab: string; status: string; post_id: string | null; by: string } | null = null;
    for (const tab of order) {
      const key = `${gid}:${tab}`;
      let read = tabCache.get(key);
      if (!read) {
        read = await readContentTab(active, gid, tab).catch((e) => ({ tab, ok: false, items: [], url: String((e as Error).message).slice(0, 120) }));
        tabCache.set(key, read);
      }
      reads.push(read);
      found = contentStatus.locatePost({ link: item.post_link, caption: item.post_link ? '' : item.caption, takenIds }, [read]);
      if (found) break;
    }
    const link = found && !item.post_link && found.post_id ? `https://www.facebook.com/groups/${gid}/posts/${found.post_id}/` : '';
    const saved = await patchContentStatus(item.post_log_id, { post_status: found?.status ?? '', post_link: link });
    if (saved?.to) item.post_status = saved.to;
    await runLog({
      level: 'info',
      message: `${idxLabel} เช็กเนื้อหาของคุณ กลุ่ม ${item.group_name || gid}: ${found ? TAB_LABEL[found.tab] : `ไม่เจอในแท็บ ${reads.map((r) => TAB_LABEL[r.tab]).join(' / ')}`}${saved?.to ? ` (บันทึกเป็น ${TAB_LABEL[contentStatus.CONTENT_TABS.find((t: { status: string }) => t.status === saved.to)?.tab] ?? saved.to})` : ''}`,
      user_id: user.id,
      meta: {
        kind: 'content_status',
        post_log_id: item.post_log_id,
        group_id: gid,
        found: found?.tab ?? null,
        by: found?.by ?? null,
        from: saved?.from ?? null,
        to: saved?.to ?? null,
        tabs: reads.map((r) => ({ tab: r.tab, ok: r.ok, posts: r.items.length, with_id: r.items.filter((i) => i.post_id).length, url: r.url })),
      },
    });
    return found?.status ?? null;
  };

  let idx = 0;
  for (const item of plan.posts) {
    idx += 1;
    const label = item.job_title || item.post_log_id;
    await runLog({
      level: 'info',
      message: `[${idx}/${plan.posts.length}] กำลังเปิดโพสต์: ${label}`,
      user_id: user.id,
      meta: { post_log_id: item.post_log_id, post_link: item.post_link },
    });
    try {
      if (active.isClosed()) {
        active = await active.context().newPage();
        active = await facebookLogin(active, user.email, user.password, {
          userLabel: user.name || user.id,
          sessionKey: String(user.env_key || user.id || user.email || 'default'),
        });
      }
      // โพสต์ที่ยังรอดำเนินการ: เช็กแท็บก่อน ยืนยันว่าเผยแพร่แล้วเท่านั้นจึงเก็บ
      // เดิมเช็กไม่ได้ (เกินโควตากลุ่ม/ไม่เจอในแท็บ) ก็เปิดลิงก์ต่อ — โพสต์ที่ยังรอคนอื่นมองไม่เห็น หน้าเปิดเป็นฟีดกลุ่ม
      // ระบบจึงอ่านไลก์/คอมเมนต์ของโพสต์อื่นมาใส่ (18 พ.ย. 2569: โพสต์รออนุมัติ 46 โพสต์มีไลก์ ค่ากลาง 26 สูงสุด 8,126)
      if (item.post_link && item.post_status === contentStatus.STATUS_PENDING) {
        const st = item.group_id
          ? await checkContentStatus(item, ['pending', 'posted', 'declined', 'removed'], `[${idx}/${plan.posts.length}]`)
          : null;
        if (st !== contentStatus.STATUS_POSTED) {
          noCollectResult.add(item.post_log_id);
          continue;
        }
      }
      if (!item.post_link) {
        if (!item.group_id) continue;
        const knownLinks = [
          ...(item.known_links || []),
          ...plan.posts.filter((p) => p.post_link && p.group_id === item.group_id).map((p) => p.post_link),
        ];
        const diag: Record<string, unknown> = {};
        // รูปอย่างเดียว (8 ธ.ค. 2569) ไม่มีข้อความ/ชื่องานในโพสต์ — ไม่ส่งชื่องาน ให้หยิบได้เฉพาะเมื่อเหลือโพสต์เดียวที่ยังไม่มีแถวใช้
        const found = await findMyPostLink(active, item.group_id, { jobTitle: item.image_only ? '' : item.job_title, caption: item.caption, knownLinks, diag, ownText: item.own_apply_text });
        if (!found) {
          // ไม่อยู่ในเผยแพร่แล้ว/รอดำเนินการ — ดูแท็บปฏิเสธแล้ว/ลบออกแล้วต่อ
          await checkContentStatus(item, ['declined', 'removed'], `[${idx}/${plan.posts.length}]`);
          await runLog({
            level: 'info',
            message: `[${idx}/${plan.posts.length}] ยังหาลิงก์โพสต์ในกลุ่ม ${item.group_name || item.group_id} ไม่เจอ (อาจยังรออนุมัติหรือถูกลบ) ข้ามไปก่อน`,
            user_id: user.id,
            meta: { kind: 'link_diag', stage: 'collect', post_log_id: item.post_log_id, group_id: item.group_id, has_caption: Boolean(item.caption), ...diag },
          });
          continue;
        }
        await patchFoundLink(item.post_log_id, { post_link: found.link, post_status: found.status });
        await runLog({
          level: 'success',
          message: `[${idx}/${plan.posts.length}] เจอลิงก์โพสต์ที่ขาดแล้ว (${found.status}) ${found.link}`,
          user_id: user.id,
          meta: { post_log_id: item.post_log_id, group_id: item.group_id, post_link: found.link },
        });
        item.post_link = found.link;
        // โพสต์ยังรออนุมัติ คนอื่นยังไม่เห็น ไม่มีคอมเมนต์ให้เก็บ
        if (found.status !== 'อนุมัติเเล้ว') continue;
      }
      const ownerNames = [user.poster_name || '', user.name || '', item.owner || '', item.company || '', item.poster_name || '']
        .map((x) => String(x || '').trim())
        .filter(Boolean);
      const { phones, commentCount, postBodyPhones, reactions, shares, comments, diag } = await scrapeCommentsAndPhones(active, item.post_link, {
        excludeAuthorNames: ownerNames,
      });
      // Facebook พาออกจากโพสต์ไปหน้ากลุ่ม (โพสต์ถูกลบ/ซ่อน/ยังไม่ผ่าน) และไม่มีหน้าต่างโพสต์ = ที่อ่านมาเป็นของโพสต์อื่นในฟีด
      // → ไม่เก็บยอด ไม่เก็บคอมเมนต์ แล้วเช็กแท็บ "เนื้อหาของคุณ" ว่าโพสต์ไปอยู่สถานะไหน (20 พ.ย. 2569)
      if (item.group_id && groupPostLink.openedPostCheck(active.url(), item.post_link, item.group_id) === 'left') {
        const dialogOpen = await active.locator(POST_DIALOG).first().isVisible({ timeout: 1000 }).catch(() => false);
        if (!dialogOpen) {
          await runLog({
            level: 'warn',
            message: `[${idx}/${plan.posts.length}] เปิดลิงก์โพสต์แล้ว Facebook พาไปหน้ากลุ่ม ไม่เก็บยอดของรอบนี้`,
            user_id: user.id,
            meta: { kind: 'post_not_opened', post_log_id: item.post_log_id, group_id: item.group_id, post_link: item.post_link, landed: active.url().slice(0, 200) },
          });
          if (!item.count_only) await checkContentStatus(item, ['posted', 'pending', 'declined', 'removed'], `[${idx}/${plan.posts.length}]`);
          noCollectResult.add(item.post_log_id);
          continue;
        }
      }
      // ลิงก์ที่บันทึกไว้ชี้โพสต์ของงานอื่น (เดิมตอนโพสต์หาไม่เจอแล้วหยิบโพสต์บนสุด) → ล้างลิงก์ ไม่เก็บคอมเมนต์ของโพสต์ผิด
      if (item.own_apply_text && leadsDb) {
        const read = await readPostForVerdict(active);
        const first = groupPostLink.postLinkVerdict(read.article, item.own_apply_text);
        // กล่องแรกตัดสินไม่ได้ → หาในทั้งหน้า แต่รับได้แค่ "ของเรา" (ทั้งหน้ามีคอมเมนต์ ห้ามใช้ล้างลิงก์)
        const verdict = first === 'unknown' && groupPostLink.postLinkVerdict(read.whole, item.own_apply_text) === 'ours' ? 'ours' : first;
        const postText = read.article;
        // ตัดสินไม่ได้ = จดไว้ให้นับได้ (เดิมเงียบ — ตรวจย้อนหลังบอก 0 ทั้งที่มีโพสต์ที่อ่านไม่ออก)
        if (verdict === 'unknown') {
          await runLog({
            level: 'info',
            message: `[${idx}/${plan.posts.length}] ตรวจไม่ได้ว่าลิงก์โพสต์เป็นของงานนี้ไหม (ไม่เห็นลิงก์สมัครในโพสต์)`,
            user_id: user.id,
            meta: { kind: 'link_unverified', post_log_id: item.post_log_id, group_id: item.group_id, post_link: item.post_link, text_len: postText.length, ...read.diag },
          });
        }
        if (verdict === 'other') {
          const cleared = item.count_only ? false : await leadsDb.clearWrongPostLink(item.post_log_id, item.post_link).catch(() => false);
          await runLog({
            level: 'warn',
            message: `[${idx}/${plan.posts.length}] ลิงก์โพสต์ที่บันทึกไว้เป็นโพสต์ของงานอื่น — ${item.count_only ? 'นับแทนบัญชีที่พัก ไม่แก้ลิงก์' : cleared ? 'ล้างลิงก์แล้ว รอบหน้าจะหาโพสต์ที่ถูก' : 'ล้างไม่ได้'}`,
            user_id: user.id,
            meta: { kind: 'link_mismatch', post_log_id: item.post_log_id, group_id: item.group_id, wrong_link: item.post_link, cleared },
          });
          noCollectResult.add(item.post_log_id);
          continue;
        }
      }
      // เปิดโพสต์ที่เคยเผยแพร่แล้วไม่ได้ = อาจถูกลบ — ยืนยันจากแท็บ "เนื้อหาของคุณ" ก่อนเปลี่ยนสถานะ
      // ไม่อยู่ทั้งแท็บเผยแพร่แล้วและลบออกแล้ว = โพสต์หายจาก Facebook → บันทึก "ถูกลบ" เลิกนับยอด
      // (ตรวจ 24 พ.ย. 2569: 13 โพสต์หายจาก Facebook แล้วแต่ระบบยังโชว์ยอดเดิม บางโพสต์ไลก์ 9,873)
      // ไม่ว่าผลไหน รอบนี้ไม่บันทึกยอด — หน้าที่เปิดไม่ใช่โพสต์ ตัวเลขที่อ่านได้ไม่ใช่ของโพสต์นี้
      if (!commentCount && !reactions && item.group_id) {
        const bodyText = await active.locator('body').innerText({ timeout: 5000 }).catch(() => '');
        if (POST_UNAVAILABLE.test(bodyText) && item.count_only) {
          await runLog({
            level: 'info',
            message: `[${idx}/${plan.posts.length}] นับแทนบัญชีที่พัก: บัญชีนี้เปิดโพสต์ไม่เห็น คงยอดเดิม`,
            user_id: user.id,
            meta: { kind: 'post_unavailable', post_log_id: item.post_log_id, group_id: item.group_id, post_link: item.post_link, verdict: 'count_only_unseen' },
          });
          noCollectResult.add(item.post_log_id);
          continue;
        }
        if (POST_UNAVAILABLE.test(bodyText)) {
          const st = await checkContentStatus(item, ['posted', 'removed'], `[${idx}/${plan.posts.length}]`);
          const gid = String(item.group_id || '').trim();
          const tab = (t: string) => {
            const read = tabCache.get(`${gid}:${t}`);
            return read ? { ok: read.ok, found: st === contentStatus.CONTENT_TABS.find((c: { tab: string }) => c.tab === t)?.status } : undefined;
          };
          const verdict = postEngagement.goneVerdict({ unavailable: true, posted: tab('posted'), removed: tab('removed') });
          if (verdict === 'removed' && st !== contentStatus.STATUS_REMOVED) {
            await patchContentStatus(item.post_log_id, { post_status: contentStatus.STATUS_REMOVED, post_link: '' });
          }
          await runLog({
            level: verdict === 'removed' ? 'warn' : 'info',
            message: `[${idx}/${plan.posts.length}] Facebook ขึ้นว่าโพสต์ไม่พร้อมใช้งาน — ${
              verdict === 'removed' ? 'ไม่อยู่ในแท็บเผยแพร่แล้ว บันทึกว่าโพสต์ถูกลบ เลิกนับยอด' : verdict === 'still_posted' ? 'ยังอยู่แท็บเผยแพร่แล้ว คงยอดเดิม' : 'เช็กแท็บไม่ได้ คงยอดเดิม'
            }`,
            user_id: user.id,
            meta: { kind: 'post_unavailable', post_log_id: item.post_log_id, group_id: item.group_id, post_link: item.post_link, verdict },
          });
          noCollectResult.add(item.post_log_id);
          continue;
        }
      }
      if (!comments.length || !reactions) {
        // จับคอมเมนต์รายคนหรือยอดไลก์ไม่ได้ — เก็บรูปแบบ aria-label (ปิดชื่อแล้ว) ไว้ไล่ว่า Facebook เปลี่ยน markup เป็นแบบไหน
        await runLog({
          level: 'info',
          message: `${comments.length ? 'อ่านยอดไลก์ไม่ได้' : 'อ่านคอมเมนต์รายคนไม่ได้'} (ยอดใต้โพสต์: ${diag.summary || '-'})`,
          user_id: plan.user_id,
          meta: { kind: 'collect_diag', post_log_id: item.post_log_id, ...diag },
        });
      }
      // โพสต์รูปอย่างเดียวที่ยังไม่ได้คอมเมนต์แคปชัน (ตอนโพสต์ยังรออนุมัติ) — เปิดโพสต์ได้แล้ว คอมเมนต์ให้ตอนนี้ (29 พ.ย. 2569)
      if (leadsDb && !item.count_only) {
        const caption = await captionComment.pendingCaptionComment(leadsDb, item.post_log_id).catch(() => null);
        if (caption) {
          const r = await commentCaptionOnPost(active, caption, user.poster_name || user.name || String(user.id));
          await captionComment.markCaptionComment(leadsDb, { postLogId: item.post_log_id }, r).catch(() => {});
          await runLog({
            level: r.posted ? 'success' : 'info',
            message: `[${idx}/${plan.posts.length}] ${r.posted ? 'คอมเมนต์แคปชันใต้โพสต์รูปแล้ว' : `ยังคอมเมนต์แคปชันไม่ได้: ${r.note}`}`,
            user_id: user.id,
            meta: { kind: 'caption_in_comment', post_log_id: item.post_log_id, commented: r.posted, note: r.note },
          });
        }
      }
      // เม้นดันโพสต์ที่อนุมัติแล้วของใบที่ Jarvis ยังรับคน วันละครั้ง (เจ้าของ 14 ธ.ค. 2569 · server/post-boost.js)
      if (leadsDb && !item.count_only) {
        const due = await postBoost.postDueBump(leadsDb, item.post_log_id).catch(() => false);
        if (due) {
          const r = await commentCaptionOnPost(active, postBoost.BUMP_TEXT, user.poster_name || user.name || String(user.id));
          await postBoost.markBump(leadsDb, item.post_log_id, r).catch(() => {});
          await runLog({
            level: 'info',
            message: `[${idx}/${plan.posts.length}] ${r.posted ? `เม้นดันโพสต์แล้ว (${postBoost.BUMP_TEXT})` : `ยังเม้นดันไม่ได้: ${r.note}`}`,
            user_id: user.id,
            meta: { kind: 'post_bump', post_log_id: item.post_log_id, commented: r.posted, note: r.note },
          });
        }
      }
      if (leadsDb && comments.length) {
        try {
          const info = (
            await leadsDb.query(
              `SELECT pl.group_id, pl.job_id, pl.user_id, j.caption, j.title
                 FROM post_logs pl LEFT JOIN jobs j ON j.id = pl.job_id WHERE pl.id = $1`,
              [item.post_log_id]
            )
          ).rows[0] || {};
          const rows = await commentLeads.saveComments(
            leadsDb,
            {
              post_log_id: item.post_log_id,
              post_link: item.post_link,
              job_id: info.job_id || item.job_id,
              group_id: info.group_id,
              user_id: info.user_id || user.id,
              caption: info.caption,
              position: String(info.title || item.job_title || '').split(' · ')[0],
            },
            comments
          );
          leadTotals.saved += comments.length;
          leadTotals.needsHuman += rows.filter((r: { needs_human: boolean; replied_at: unknown; reply_text: unknown }) => r.needs_human && !r.reply_text).length;
          // ตอบเฉพาะคอมเมนต์ที่ยังเห็นบนหน้านี้ (หา aria ของคอมเมนต์จาก key เดียวกัน)
          const ariaByKey = new Map(comments.map((c) => [commentLeads.commentKey(c, item.post_link), c.aria]));
          // นับแทนบัญชีที่พัก = ไม่ตอบในนามบัญชีนี้ (คอมเมนต์ยังเก็บไว้ให้คนตอบ)
          for (const row of item.count_only ? [] : commentLeads.pendingReplies(rows)) {
            if (repliesLeft <= 0) break;
            const aria = ariaByKey.get(row.comment_key);
            if (!aria) continue;
            repliesLeft -= 1;
            const err = await replyToComment(active, aria, row.reply_text);
            await commentLeads.markReplied(leadsDb, row.id, err);
            if (!err) leadTotals.replied += 1;
            await safePageWait(active, 15000 + Math.floor(Math.random() * 20000));
          }
        } catch (leadErr) {
          await runLog({
            level: 'warn',
            message: `[${idx}/${plan.posts.length}] บันทึก/ตอบคอมเมนต์ไม่สำเร็จ: ${String((leadErr as Error).message).slice(0, 160)}`,
            user_id: user.id,
          });
        }
      }
      const excludedForThisPost = new Set(excludedPhones);
      postBodyPhones
        .map((x) => normalizeThaiPhoneDigits(x))
        .filter((x): x is string => !!x)
        .forEach((x) => excludedForThisPost.add(x));
      // ตัดเบอร์จาก metadata งาน (owner/company/job title) กันเบอร์เจ้าของงานหลุดจากข้อความคอมเมนต์
      buildExcludedPhoneSet([item.owner, item.company, item.job_title].filter(Boolean).join(' '))
        .forEach((x) => excludedForThisPost.add(x));
      // ด่านแรก: ตัดเบอร์ต้องห้าม (เจ้าของงาน/โพสต์/caption)
      const kept = filterPhonesForCollect(phones, { excluded: excludedForThisPost, seenToday: new Set<string>() });
      pendingByPost.set(item.post_log_id, { commentCount, phones: kept, reactions, shares, item });
      await runLog({
        level: 'success',
        message: `[${idx}/${plan.posts.length}] สแกนเสร็จ — Comment ${commentCount}, พบเบอร์ผู้สนใจ ${kept.length} รายการ`,
        user_id: user.id,
        meta: { post_log_id: item.post_log_id, phones: kept.slice(0, 5) },
      });
    } catch (e) {
      const msg = (e as Error).message;
      await runLog({
        level: 'error',
        message: `[${idx}/${plan.posts.length}] ล้มเหลว: ${msg.slice(0, 200)}`,
        user_id: user.id,
        meta: { post_log_id: item.post_log_id },
      });
    }
    /** ถ้าแท็บถูกปิดระหว่างสแกน อย่าเรียก waitForTimeout — เดิมจะ throw แล้วหยุดทั้งคิว */
    if (active.isClosed()) {
      try {
        const ctx = page.context();
        active = await ctx.newPage();
        active = await facebookLogin(active, user.email, user.password, {
          userLabel: user.name || user.id,
          sessionKey: String(user.env_key || user.id || user.email || 'default'),
        });
        await runLog({
          level: 'warn',
          message: `[${idx}/${plan.posts.length}] แท็บปิดกลางทาง — เปิดแท็บใหม่และล็อกอินแล้ว (ทำโพสต์ถัดไปต่อ)`,
          user_id: user.id,
        });
      } catch (reopenErr) {
        await runLog({
          level: 'error',
          message: `Browser/context ใช้งานไม่ได้หลังแท็บปิด: ${String((reopenErr as Error).message).slice(0, 180)}`,
          user_id: user.id,
        });
        throw reopenErr;
      }
    }
    await safePageWait(active, 800);
  }

  for (const item of plan.posts) {
    if (!item.post_link) continue; // ยังหาลิงก์ไม่เจอ ไม่มีอะไรให้บันทึก
    if (noCollectResult.has(item.post_log_id)) continue;
    // เปิดโพสต์ไม่สำเร็จรอบนี้ = ไม่มีผลให้บันทึก (เดิมส่ง 0 ทับยอดเดิม)
    const st = pendingByPost.get(item.post_log_id);
    if (!st) continue;
    const phonesFinal = st.phones || [];
    const phoneStr = phonesFinal.length ? phonesFinal.join(', ').slice(0, CUSTOMER_PHONE_MAX_LEN) : '';
    await patchCollectResult(item.post_log_id, {
      comment_count: st.commentCount,
      customer_phone: phoneStr,
      reactions: st.reactions,
      shares: st.shares,
    });
  }
  if (leadsDb) {
    await runLog({
      level: 'info',
      message: `คอมเมนต์รอบนี้ ${leadTotals.saved} รายการ · ตอบแล้ว ${leadTotals.replied} · รอคนตอบ ${leadTotals.needsHuman}`,
      user_id: user.id,
      meta: { kind: 'comment_leads', ...leadTotals },
    });
  }
  await runLog({
    level: 'info',
    message: 'จบรอบเก็บ Comment ทั้งหมด (เบอร์ต่อโพสต์ — ตัดเฉพาะเบอร์ใน caption/โพสต์และซ้ำในคอมเมนต์เดียวกัน)',
    user_id: user.id,
  });
});
