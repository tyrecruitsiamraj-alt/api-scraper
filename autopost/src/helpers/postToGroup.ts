import type { Page, Locator } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import type { PostItem } from '../types/config';
import { capturePostFailureArtifacts } from './capturePostFailureArtifacts';
import { commentCaptionOnPost } from './commentCaption';
import { composerPostsAs } from './pageIdentity';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const captionComment = require('../../server/caption-comment') as {
  splitCaption: (o: { enabled: boolean; imageAttached: boolean; caption: string; shortText?: string }) => { postText: string; commentText: string };
  latestCaptionPost: (db: unknown, m: { userId?: string; groupId: string; jobId?: string | null }) => Promise<{ id: string; post_link: string | null; post_status: string | null } | null>;
  markCaptionComment: (db: unknown, where: { postLogId?: string }, r: { posted: boolean; note: string | null }) => Promise<void>;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const postBackground = require('../../server/post-background') as {
  BG_FAIL_PREFIX: string;
  BG_PICK_FAILED: string;
  BG_TOGGLE_RE: RegExp;
  BG_SWATCH_RE: RegExp;
  backgroundBlockReason: (o: { bg: number | null | undefined; imageAttached: boolean; text: string }) => string | null;
  pickBackgroundSwatch: (labels: string[], n: number) => number;
  describeLabels: (labels: string[], max?: number) => string;
};
import {
  humanBrowsePage,
  humanClick,
  humanPause,
  humanReviewBeforePost,
  humanType,
} from './humanBehavior';
import { saveToSheet } from './saveToSheet';
import { COMPOSER_TRIGGER, ensureGroupMembership, MEMBERSHIP_MESSAGE, readGroupPageHint, type MembershipState } from './groupMembership';
import { readGroupName, rememberGroupName } from './groupName';
import { pasteCaption } from './pasteCaption';

/** รวม goto my_posted + pending + สำรองฟีด + POST Sheet + postLog */
const SAVE_TO_SHEET_MAX_MS = Math.min(240000, Math.max(30000, Number(process.env.SAVE_TO_SHEET_MAX_MS) || 120000));

/**
 * รอบเปิด composer ใหม่ทั้งดีล (goto กลุ่ม + คลิก + ตรวจ dialog)
 * เจ้าของเคาะ 10 พ.ย. 2569: เดิม 8 รอบ × รีเฟรชได้รอบละ 12 ครั้ง = โหลดหน้ากลุ่มได้ร้อยกว่าครั้งต่อกลุ่ม เป็นพฤติกรรมบอท
 * เหลือ 3 รอบ × 2 ครั้ง และพักระหว่างรอบเหมือนคนรอแล้วลองใหม่ — ไม่ได้ก็ข้ามกลุ่ม
 */
const MAX_COMPOSER_OPEN_ATTEMPTS = Math.min(15, Math.max(1, Number(process.env.GROUP_COMPOSER_OPEN_ATTEMPTS) || 3));

/** หลังคลิกช่องโพสต์แล้วยังขึ้น toast เทคนิค — รีเฟรชซ้ำได้กี่ครั้งก่อนขยับรอบนอก */
const MAX_TOAST_RELOAD_AFTER_CLICK = Math.min(20, Math.max(1, Number(process.env.GROUP_TOAST_RELOAD_MAX) || 2));

export type CaptionCommentResult = { mode: 'image_only' | 'short_text'; commented: boolean; note: string | null };

export interface PostToGroupOptions {
  userLabel: string;
  posterName: string;
  sheetUrl: string;
  blacklistGroups?: string[];
  /** สำหรับ runLog */
  assignmentId?: string;
  userId?: string;
  jobId?: string;
  groupId?: string;
  /** โควต้ากดเข้าร่วมกลุ่มของรอบนี้ (ไม่ส่ง = ไม่กดเข้าร่วมให้) */
  joinBudget?: { used: number; max: number };
  /** ผลตรวจสมาชิกกลุ่มของการโพสต์ครั้งนี้ — postAll ใช้เขียน log */
  /** visitor = กลุ่มที่โพสต์ได้โดยไม่ต้องเป็นสมาชิก (state รายงานเป็น member ให้รอบโพสต์ทำต่อเหมือนเดิม) */
  membership?: { state: MembershipState; message: string | null; visitor?: boolean };
  /** Facebook ไม่รับโพสต์หลังกดปุ่ม — ข้อความที่ Facebook แสดง (postAll ใช้เขียน log) */
  postError?: string;
  /** ไม่ได้กดโพสต์เพราะทำตามใบสั่งไม่ได้ (เช่น ใส่พื้นหลังสีไม่ได้) — เหตุ ไม่ใช่ Facebook ไม่รับ ไม่นับว่าบัญชีโดนจำกัด */
  skipReason?: string;
  /** รายละเอียดเทคนิคของ skipReason (ชื่อปุ่มที่เห็น ฯลฯ) — เก็บใน run_logs.meta ไม่ขึ้นโน้ตใบ */
  skipDetail?: string;
  /** บัญชีทดลอง "โพสต์รูปอย่างเดียว แล้วคอมเมนต์แคปชัน" (server/caption-comment.js) */
  captionToComment?: boolean;
  /**
   * เครื่องนี้คอมเมนต์ภายหลังได้ (ต่อฐานตรง + มีคอลัมน์รอคอมเมนต์) — ใบสั่ง "ข้อความสั้น + คอมเมนต์" จาก Jarvis ใช้ตัวนี้
   * แทนสวิตช์รายบัญชี · ไม่พร้อม = โพสต์แคปชันเต็มกับรูปแบบเดิม (โพสต์ว่าง/ลิงก์หายไม่ได้)
   */
  commentReady?: boolean;
  /**
   * ผล: โพสต์รอบนี้แคปชันไปคอมเมนต์ — คอมเมนต์แล้วหรือยัง (postAll ใช้เขียน log)
   * mode = ในตัวโพสต์มีอะไร: image_only = รูปอย่างเดียว · short_text = ข้อความสั้น (8 ธ.ค. 2569 log เคยขึ้น "รูปอย่างเดียว" กับข้อความสั้น)
   */
  captionComment?: CaptionCommentResult;
  /** บัญชีนี้โพสต์ในนามเพจ — หน้าสร้างโพสต์ต้องขึ้นชื่อเพจนี้ ไม่ขึ้น = ไม่กดโพสต์ (pageIdentity.ts) */
  postAsPageName?: string;
  /** เลขเพจที่โพสต์ในนาม — บันทึกลง post_logs.as_page_id */
  postAsPageId?: string;
}

/** ทำให้ชื่อกลุ่มที่อ่านจากหน้าเว็บเป็นข้อความเดียวสม่ำเสมอ (ใช้วิเคราะห์ย้อนหลังได้) */
function normalizeGroupName(raw: string): string {
  return raw
    .replace(/\u200b|\ufeff/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Toast ข้อผิดพลาดทางเทคนิคของ Facebook (รวมข้อความยาวแบบ UI ไทย) */
async function hasTechnicalErrorToast(page: Page): Promise<boolean> {
  const byPhrase = page
    .locator('div')
    .filter({ hasText: /เกิดข้อผิดพลาดขึ้น/ })
    .filter({ hasText: /ข้อผิดพลาดทางเทคนิค/ })
    .first();
  if (await byPhrase.isVisible({ timeout: 600 }).catch(() => false)) return true;
  const en = page.getByText(/technical error|something went wrong/i).first();
  return en.isVisible({ timeout: 400 }).catch(() => false);
}

/** ปิดแถบแจ้งเตือนเหลือง — ลดโอกาสค้าง / โฟกัสผิดก่อนเปิด dialog */
async function dismissTechnicalErrorToast(page: Page): Promise<void> {
  const toast = page
    .locator('div')
    .filter({ hasText: /เกิดข้อผิดพลาดขึ้น/ })
    .filter({ hasText: /ข้อผิดพลาดทางเทคนิค|technical/i })
    .first();
  if (!(await toast.isVisible({ timeout: 500 }).catch(() => false))) return;
  const closeScoped = toast.locator('[aria-label="ปิด"], [aria-label="Close"], [aria-label="Dismiss"]').first();
  if (await closeScoped.isVisible({ timeout: 1000 }).catch(() => false)) {
    await closeScoped.click({ timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(400);
    return;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
}

/** ปุ่มโพสต์ใน dialog สร้างโพสต์ (ไม่ใช่ปุ่มอื่นบนหน้า) */
const POST_BTN_IN_DIALOG_SEL =
  'div[aria-label="โพสต์"][role="button"], [aria-label="Post"][role="button"], div[role="button"]:has-text("โพสต์"), div[role="button"]:has-text("Post")';

/**
 * รอ dialog สร้างโพสต์จริง — ต้องมีทั้งช่องพิมพ์และปุ่มโพสต์
 * ใช้ .last() เพราะ FB มักซ้อน dialog; ไม่ fallback ไปช่อง comment ด้านหลัง
 */
async function waitForCreatePostDialog(page: Page): Promise<Locator> {
  const strict = page
    .locator('[role="dialog"]')
    .filter({ has: page.locator('div[contenteditable="true"][role="textbox"]') })
    .filter({ has: page.locator(POST_BTN_IN_DIALOG_SEL) })
    .last();
  try {
    await strict.waitFor({ state: 'visible', timeout: 14000 });
    return strict;
  } catch {
    /** บางกลุ่มปุ่มโพสต์โผล่ช้า — จับจากหัวข้อ dialog แทน */
    const loose = page
      .locator('[role="dialog"]')
      .filter({ hasText: /สร้างโพสต์|Create post|สาธารณะ|public post|เพิ่มลงในโพสต์|Add to your post/i })
      .filter({ has: page.locator('div[contenteditable="true"][role="textbox"]') })
      .last();
    await loose.waitFor({ state: 'visible', timeout: 14000 });
    return loose;
  }
}

/** เดินขึ้น DOM ว่าเป็นโซน comment (รูปที่ 2 — พิมพ์ใต้โพสต์) หรือไม่ */
async function editorAnchoredInCommentUI(ed: Locator): Promise<boolean> {
  return ed
    .evaluate((el: HTMLElement) => {
      const BAD =
        /แสดงความคิดเห็น|ความคิดเห็น|Write a comment|พิมพ์ความคิดเห็น|Comment as|แสดงความคิดเห็นเป็นสาธารณะ/i;
      let n: HTMLElement | null = el;
      for (let d = 0; d < 45 && n; d++) {
        const lab = n.getAttribute?.('aria-label') || '';
        const aph = n.getAttribute?.('aria-placeholder') || '';
        const dph = n.getAttribute?.('data-placeholder') || '';
        const tid = n.getAttribute?.('data-testid') || '';
        if (BAD.test(lab) || BAD.test(aph) || BAD.test(dph)) return true;
        if (/comment_composer|ufi_composer|composerCommentsInput|UFICommentComposer|story_comment/i.test(tid))
          return true;
        n = n.parentElement;
      }
      return false;
    })
    .catch(() => false);
}

/** เลือกช่อง caption ใน dialog — ข้ามช่องที่ดูเหมือน comment แล้วเลือกช่องที่สูงสุด (มักเป็นกล่องโพสต์หลัก) */
async function pickComposerEditorInDialog(dialog: Locator): Promise<Locator> {
  const editors = dialog.locator('div[contenteditable="true"][role="textbox"]');
  const n = await editors.count();
  const commentLike = /ความคิดเห็น|comment|แสดงความคิด|Write a comment|พิมพ์ความคิดเห็น/i;

  let bestIdx = 0;
  let bestH = -1;
  for (let i = 0; i < n; i++) {
    const ed = editors.nth(i);
    const hint =
      `${(await ed.getAttribute('aria-placeholder')) || ''} ${(await ed.getAttribute('data-placeholder')) || ''} ${(await ed.getAttribute('placeholder')) || ''} ${(await ed.getAttribute('aria-label')) || ''}`;
    if (commentLike.test(hint)) continue;
    if (await editorAnchoredInCommentUI(ed)) continue;
    const visible = await ed.isVisible().catch(() => false);
    if (!visible) continue;
    const box = await ed.boundingBox().catch(() => null);
    const h = box?.height ?? 0;
    if (h > bestH) {
      bestH = h;
      bestIdx = i;
    }
  }
  if (bestH >= 28) return editors.nth(bestIdx);
  return editors.first();
}

/** ยืนยันว่าโฟกัสอยู่ใน element ภายใต้ dialog สร้างโพสต์ */
async function focusComposerSafely(page: Page, dialog: Locator, editor: Locator, userLabel: string): Promise<void> {
  await editor.scrollIntoViewIfNeeded().catch(() => {});
  await humanClick(page, editor).catch(() => editor.click({ force: true, timeout: 8000 }));
  await humanPause(page, 350, 750);
  await editor.focus();
  await humanPause(page, 450, 900);

  const ok = await editor
    .evaluate((el) => {
      let n: HTMLElement | null = el as HTMLElement;
      while (n) {
        if (n.getAttribute?.('role') === 'dialog') return true;
        n = n.parentElement;
      }
      return false;
    })
    .catch(() => false);

  if (!ok) {
    await editor.click({ force: true });
    await page.waitForTimeout(400);
  }

  const activeInDialog = await page
    .evaluate(() => {
      const a = document.activeElement;
      if (!a) return false;
      let n: HTMLElement | null = a as HTMLElement;
      while (n) {
        if (n.getAttribute?.('role') === 'dialog') return true;
        n = n.parentElement;
      }
      return false;
    })
    .catch(() => false);

  if (!activeInDialog) {
    console.log(`⚠️ [${userLabel}] โฟกัสอาจไม่อยู่ใน dialog โพสต์ — คลิกช่อง composer อีกครั้ง`);
    await editor.click({ force: true });
    await editor.focus();
    await page.waitForTimeout(500);
  }
}

async function closeComposerDialogAfterPost(page: Page, dialog: Locator, userLabel: string): Promise<void> {
  try {
    await Promise.race([
      dialog.waitFor({ state: 'hidden', timeout: 8000 }),
      dialog.waitFor({ state: 'detached', timeout: 8000 }),
    ]);
  } catch {
    console.log(`⚠️ [${userLabel}] dialog โพสต์ยังไม่ปิดภายใน 8s — กด Escape ซ้ำ`);
  }
  for (let i = 0; i < 12; i++) {
    const still = await dialog.isVisible().catch(() => false);
    if (!still) break;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(350);
  }
  await page.waitForTimeout(400);
}

/** ข้อความที่ Facebook ใช้บอกว่าไม่รับโพสต์ */
const POST_REJECTED_RE =
  /ไม่สามารถโพสต์|โพสต์ไม่ได้|ถูกจำกัด|ถูกบล็อก|บล็อกชั่วคราว|มาตรฐานชุมชน|สแปม|ลองอีกครั้งในภายหลัง|เกิดข้อผิดพลาด|can['’]t post|couldn['’]t post|unable to post|restricted|temporarily blocked|community standards|spam|try again later|something went wrong/i;

/** ปุ่มโพสต์ยังขึ้นว่ากำลังส่ง (อัปโหลดรูปช้า) — รอต่อได้ */
const POSTING_IN_PROGRESS_RE = /กำลังโพสต์|Posting/i;

/** ข้อความใน dialog / แถบแจ้งเตือนที่เห็นอยู่ ไม่รวมข้อความที่พิมพ์ในช่องโพสต์ */
async function readVisibleFacebookNotices(page: Page): Promise<string[]> {
  return page
    .evaluate(() => {
      const out: string[] = [];
      const nodes = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"]');
      nodes.forEach((el) => {
        const box = (el as HTMLElement).getBoundingClientRect();
        if (box.width === 0 || box.height === 0) return;
        const clone = el.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('[contenteditable="true"]').forEach((n) => n.remove());
        const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) out.push(text.slice(0, 400));
      });
      return out;
    })
    .catch(() => [] as string[]);
}

/**
 * หลังกดโพสต์: รอให้ Facebook ปิดหน้าต่างโพสต์เอง และไม่มีข้อความปฏิเสธ
 * คืน null = Facebook รับโพสต์ · คืนข้อความ = Facebook ไม่รับ (ข้อความที่ Facebook แสดง)
 */
async function waitForPostAccepted(
  page: Page,
  dialog: Locator,
  userLabel: string,
  beforeClick: string[]
): Promise<string | null> {
  // ข้อความที่ขึ้นค้างอยู่ก่อนกดโพสต์ไม่นับ — นับเฉพาะที่ Facebook ตอบหลังกด
  const findNewRejection = (notices: string[]): string | undefined =>
    notices.find((t) => {
      const hit = t.match(POST_REJECTED_RE)?.[0];
      return Boolean(hit) && !beforeClick.some((b) => b.includes(hit!));
    });
  const startedAt = Date.now();
  const baseDeadline = startedAt + 30000;
  const hardDeadline = startedAt + 90000;
  while (true) {
    const rejected = findNewRejection(await readVisibleFacebookNotices(page));
    if (rejected) {
      console.log(`❌ [${userLabel}] Facebook ไม่รับโพสต์: ${rejected}`);
      return rejected;
    }
    const open = await dialog.isVisible().catch(() => false);
    if (!open) {
      // ข้อความปฏิเสธบางแบบขึ้นหลังหน้าต่างโพสต์ปิด
      await page.waitForTimeout(2500);
      const after = findNewRejection(await readVisibleFacebookNotices(page));
      if (after) {
        console.log(`❌ [${userLabel}] Facebook ไม่รับโพสต์: ${after}`);
        return after;
      }
      return null;
    }
    const now = Date.now();
    if (now >= hardDeadline) break;
    if (now >= baseDeadline) {
      const btnText = await dialog.locator(POST_BTN_IN_DIALOG_SEL).last().innerText().catch(() => '');
      if (!POSTING_IN_PROGRESS_RE.test(btnText)) break;
    }
    await page.waitForTimeout(700);
  }
  const notices = await readVisibleFacebookNotices(page);
  const waitedSec = Math.round((Date.now() - startedAt) / 1000);
  const detail = notices.length ? ` หน้าจอเขียนว่า: ${notices.join(' | ').slice(0, 300)}` : '';
  console.log(`❌ [${userLabel}] หน้าต่างโพสต์ไม่ปิดภายใน ${waitedSec}s`);
  return `หน้าต่างโพสต์ไม่ปิดหลังกดโพสต์ ${waitedSec} วินาที${detail}`;
}

/**
 * ก่อน page.goto ไป my_posted — ต้องไม่มี dialog ค้าง (มิฉะนั้นนำทางอาจไม่เกิด / ค้างหน้าเดิม)
 */
async function dismissPostComposerOverlays(page: Page, userLabel: string): Promise<void> {
  for (let i = 0; i < 14; i++) {
    const postComposerDlg = page
      .locator('[role="dialog"]')
      .filter({ has: page.locator(POST_BTN_IN_DIALOG_SEL) })
      .first();
    const anyDlg = page.locator('[role="dialog"]').first();
    const hasPostDlg = await postComposerDlg.isVisible({ timeout: 400 }).catch(() => false);
    const hasAny = await anyDlg.isVisible({ timeout: 400 }).catch(() => false);
    if (!hasPostDlg && !hasAny) break;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(350);
  }
  await page.waitForTimeout(300);
  if (await page.locator('[role="dialog"]').first().isVisible({ timeout: 500 }).catch(() => false)) {
    console.log(`⚠️ [${userLabel}] ยังมี dialog ค้างหลังโพสต์ — ลอง Escape เพิ่ม`);
    for (let j = 0; j < 6; j++) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(400);
    }
  }
}

/** ชื่อ (aria-label) ของทุกชิ้นที่มีชื่อในหน้าสร้างโพสต์ ตามลำดับบนจอ — ชิ้นที่มองไม่เห็นเป็น '' (ลำดับตรงกับ locator('[aria-label]').nth) */
async function composerLabels(dialog: Locator): Promise<string[]> {
  return dialog
    .evaluate((root) =>
      Array.from(root.querySelectorAll('[aria-label]')).map((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? el.getAttribute('aria-label') || '' : '';
      })
    )
    .catch(() => [] as string[]);
}

/** สี/พื้นของกล่องข้อความและกรอบรอบ ๆ — เทียบก่อน/หลังกดสี เพื่อรู้ว่าพื้นหลังขึ้นจริง */
async function composerLook(dialog: Locator): Promise<string> {
  return dialog
    .evaluate((root) => {
      const box = root.querySelector('[contenteditable="true"][role="textbox"]') || root.querySelector('[contenteditable="true"]');
      if (!box) return '';
      const parts: string[] = [];
      let el: Element | null = box;
      for (let i = 0; el && el !== root && i < 10; i++, el = el.parentElement) {
        const cs = getComputedStyle(el);
        parts.push(`${cs.backgroundImage}|${cs.backgroundColor}|${cs.color}`);
      }
      return parts.join('~');
    })
    .catch(() => '');
}

/**
 * ใส่พื้นหลังสีให้โพสต์ข้อความสั้น (ใบสั่ง Jarvis · 9 ธ.ค. 2569 เจ้าของส่งคลิป: ข้อความไม่เกิน 130 ตัวบนพื้นแดง ข้อมูลเต็มไปคอมเมนต์)
 * เปิดแถบพื้นหลัง → กดสีลำดับ n → เช็กว่ากล่องข้อความเปลี่ยนสีจริง
 * คืนเหตุเมื่อใส่ไม่ได้ (คนเรียกต้องไม่กดโพสต์) พร้อมชื่อปุ่มที่เห็นจริง ใช้แก้ตัวเลือกปุ่มครั้งถัดไป
 * 11 ธ.ค. 2569: รุ่นแรกหาปุ่มจากชื่อที่เดาไว้ หาไม่เจอแล้วโพสต์ข้อความเปล่า (PEO6911004 เลือกแดง ขึ้นเป็นข้อความธรรมดา)
 */
async function applyPostBackground(
  page: Page,
  dialog: Locator,
  n: number,
  userLabel: string
): Promise<{ issue: string | null; plainLook: string | null }> {
  const before = await composerLook(dialog);
  const fail = (issue: string) => ({ issue, plainLook: before });
  let labels = await composerLabels(dialog);
  let idx = postBackground.pickBackgroundSwatch(labels, n);
  if (idx < 0) {
    const toggle = labels.findIndex((l) => postBackground.BG_TOGGLE_RE.test(l) && !/ซ่อน|hide/i.test(l));
    if (toggle < 0) return fail(`ไม่เจอปุ่มเปิดพื้นหลังในหน้าสร้างโพสต์ (ปุ่มที่เห็น: ${postBackground.describeLabels(labels)})`);
    await humanClick(page, dialog.locator('[aria-label]').nth(toggle));
    await humanPause(page, 700, 1300);
    labels = await composerLabels(dialog);
    idx = postBackground.pickBackgroundSwatch(labels, n);
  }
  if (idx < 0) {
    const bgLike = labels.filter((l) => postBackground.BG_SWATCH_RE.test(l));
    return fail(`ไม่เจอพื้นหลังลำดับ ${n} (ปุ่มที่เห็น: ${postBackground.describeLabels(bgLike.length ? bgLike : labels)})`);
  }
  const chosen = labels[idx];
  await humanClick(page, dialog.locator('[aria-label]').nth(idx));
  await humanPause(page, 800, 1400);
  const after = await composerLook(dialog);
  if (!after || after === before) return fail(`กดพื้นหลังลำดับ ${n} ("${chosen}") แล้ว กล่องข้อความไม่เปลี่ยนสี`);
  console.log(`🎨 [${userLabel}] ใส่พื้นหลังลำดับ ${n} แล้ว ("${chosen}")`);
  return { issue: null, plainLook: before };
}

/** ปิดหน้าสร้างโพสต์โดยไม่โพสต์ — Facebook ถามยืนยันทิ้งโพสต์ที่พิมพ์ไว้ ให้กดทิ้ง */
async function discardComposer(page: Page, dialog: Locator, userLabel: string): Promise<void> {
  for (let i = 0; i < 4; i++) {
    if (!(await dialog.isVisible().catch(() => false))) break;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(600);
    const discard = page
      .locator('[role="dialog"] [role="button"], [role="alertdialog"] [role="button"]')
      .filter({ hasText: /^\s*(ทิ้ง|ละทิ้ง|ทิ้งโพสต์|Discard|Discard post|Leave|ออก)\s*$/i })
      .first();
    if (await discard.isVisible().catch(() => false)) {
      await humanClick(page, discard).catch(() => {});
      await page.waitForTimeout(700);
    }
  }
  if (await dialog.isVisible().catch(() => false)) console.log(`⚠️ [${userLabel}] ปิดหน้าสร้างโพสต์ไม่สนิท — ไม่ได้กดโพสต์`);
  await dismissPostComposerOverlays(page, userLabel);
}

/**
 * แนบรูปเข้าช่องสร้างโพสต์ (Content Orchestrator เฟส 3).
 * FB ซ่อน input[type=file] ไว้ — Playwright setInputFiles ได้แม้ input ถูกซ่อน.
 * ถ้าไม่พบช่อง/พลาด = คืน false แล้วโพสต์เป็นข้อความล้วนต่อ (ไม่ทำให้ทั้งงานพัง).
 */
async function uploadImageToComposer(
  page: Page,
  dialog: Locator,
  imagePath: string,
  userLabel: string
): Promise<boolean> {
  try {
    let fileInput = dialog.locator('input[type="file"]').first();
    if (!(await fileInput.count())) {
      /** บาง layout ต้องกด "รูปภาพ/วิดีโอ" ให้ FB mount input ก่อน */
      const photoBtn = dialog
        .locator(
          'div[aria-label="รูปภาพ/วิดีโอ"][role="button"], div[aria-label="ภาพถ่าย/วิดีโอ"][role="button"], div[aria-label="Photo/video"][role="button"], [aria-label*="รูปภาพ/วิดีโอ"][role="button"], [aria-label*="Photo/video"][role="button"]'
        )
        .first();
      if (await photoBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await humanClick(page, photoBtn).catch(() => {});
        await page.waitForTimeout(900);
      }
      fileInput = dialog.locator('input[type="file"]').first();
    }
    if (!(await fileInput.count())) {
      /** สำรอง: input ระดับหน้า (บางครั้ง FB ผูก input นอก dialog) */
      fileInput = page.locator('input[type="file"]').last();
    }
    if (!(await fileInput.count())) {
      console.log(`⚠️ [${userLabel}] ไม่พบช่องอัปโหลดรูป — โพสต์เป็นข้อความล้วน`);
      return false;
    }

    await fileInput.setInputFiles(imagePath);

    /** รอ preview รูปโผล่ใน dialog (thumbnail / ปุ่มแก้ไข-ลบรูป) */
    const preview = dialog
      .locator(
        'div[aria-label="ลบรูปภาพ"], div[aria-label="ลบภาพ"], div[aria-label="Remove photo"], [aria-label*="แก้ไขทั้งหมด"], [aria-label*="Edit all"], img[src^="blob:"], img[src^="data:"]'
      )
      .first();
    const ok = await preview.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
    await page.waitForTimeout(1200);
    console.log(ok ? `🖼️ [${userLabel}] แนบรูปแล้ว` : `🖼️ [${userLabel}] อัปโหลดรูป (ไม่พบ preview ชัด — ไปต่อ)`);
    // คืนว่าเห็นรูปใน dialog จริงไหม — โพสต์รูปอย่างเดียวต้องเห็นรูปก่อน ไม่งั้นโพสต์แบบมีแคปชันตามเดิม
    return ok;
  } catch (e) {
    console.log(`⚠️ [${userLabel}] แนบรูปไม่สำเร็จ: ${(e as Error).message} — โพสต์เป็นข้อความล้วน`);
    return false;
  }
}

/**
 * โพสต์รูปอย่างเดียวเสร็จ: ถ้าโพสต์ขึ้นกลุ่มแล้ว (อนุมัติแล้ว + มีลิงก์) เปิดโพสต์แล้วคอมเมนต์แคปชันทันที
 * โพสต์รออนุมัติ/หาลิงก์ไม่เจอ = รอบเก็บคอมเมนต์เป็นคนคอมเมนต์ให้เมื่อโพสต์ขึ้นแล้ว
 */
async function commentCaptionRightAway(
  page: Page,
  options: PostToGroupOptions,
  gID: string,
  commentText: string,
  userLabel: string,
  mode: CaptionCommentResult['mode']
): Promise<CaptionCommentResult> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const db = require('../../server/db');
    const row = await captionComment.latestCaptionPost(db, {
      userId: options.userId,
      groupId: options.groupId || gID,
      jobId: options.jobId ?? null,
    });
    if (!row) return { mode, commented: false, note: 'ไม่เจอแถวบันทึกโพสต์ — รอบเก็บคอมเมนต์จะลองให้' };
    if (!row.post_link || row.post_status !== 'อนุมัติเเล้ว') {
      return { mode, commented: false, note: 'โพสต์ยังไม่ขึ้นกลุ่ม — คอมเมนต์แคปชันในรอบเก็บคอมเมนต์' };
    }
    await humanPause(page, 4000, 9000);
    await page.goto(row.post_link, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);
    await dismissCommonFacebookPopups(page);
    let r = await commentCaptionOnPost(page, commentText, userLabel);
    // ยังไม่ได้กดส่ง (หาช่องไม่เจอ/หน้าโหลดไม่ครบ) = เปิดโพสต์ใหม่แล้วลองอีกครั้ง · กดส่งไปแล้วห้ามลองซ้ำ (กันคอมเมนต์ซ้ำ)
    if (!r.posted) {
      console.log(`🔁 [${userLabel}] คอมเมนต์แคปชันไม่สำเร็จ (${r.note}) — เปิดโพสต์ใหม่แล้วลองอีกครั้ง`);
      await humanPause(page, 3000, 6000);
      await page.goto(row.post_link, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(5000);
      await dismissCommonFacebookPopups(page);
      r = await commentCaptionOnPost(page, commentText, userLabel);
    }
    await captionComment.markCaptionComment(db, { postLogId: row.id }, r);
    return { mode, commented: r.posted, note: r.note };
  } catch (e) {
    return { mode, commented: false, note: `คอมเมนต์แคปชันไม่สำเร็จ: ${String((e as Error).message).slice(0, 160)}` };
  }
}

/**
 * โพสต์งานลงกลุ่ม Facebook (Master Bot User 1-8)
 */
export async function postToGroup(
  page: Page,
  request: APIRequestContext,
  postItem: PostItem,
  gID: string,
  options: PostToGroupOptions
): Promise<boolean> {
  const { userLabel, posterName, sheetUrl, blacklistGroups = [] } = options;

  const groupUrl = `https://www.facebook.com/groups/${gID}`;

  try {
    await page.goto(groupUrl, { waitUntil: 'domcontentloaded' });
    await dismissCommonFacebookPopups(page);
    await humanBrowsePage(page);

    // h1 แรกของหน้าอาจเป็น "การแจ้งเตือน"/"แชท" — readGroupName เลือกชื่อจากเนื้อหาหลัก/ชื่อแท็บ
    const readName = await readGroupName(page);
    const groupName = readName ?? 'กลุ่มส่วนตัว';
    // เก็บชื่อกลุ่มจริงไว้ให้หน้าเว็บ/Jarvis แสดงแทนเลขกลุ่ม
    await rememberGroupName(gID, readName);
    const memberCount = await page
      .evaluate(() => {
        const m = document.body.innerText.match(/([\d,.]+[MK]?)\s*(สมาชิก|members)/i);
        return m ? m[1] : '0';
      })
      .catch(() => '0');

    const postTriggerSel = COMPOSER_TRIGGER;

    // ยังไม่ได้เป็นสมาชิก = ไม่มีช่องเขียนโพสต์: กดเข้าร่วมให้ (มีโควต้าต่อรอบ) ถ้าเข้าไม่ได้ทันทีก็ข้ามกลุ่มนี้
    if (options.joinBudget) {
      const state = await ensureGroupMembership(page, options.joinBudget, userLabel);
      // โพสต์ได้โดยไม่ต้องเข้าร่วม (visitor) = โพสต์ต่อเหมือนสมาชิก ไม่กดเข้าร่วมกลางรอบโพสต์ — รอบเช็กกลุ่มเป็นคนกด
      const canPost = state === 'member' || state === 'visitor';
      let message: string | null = state === 'member' || state === 'visitor' ? null : MEMBERSHIP_MESSAGE[state];
      if (state === 'unknown') {
        // ไม่เจอทั้งช่องโพสต์และปุ่มเข้าร่วม: เก็บภาพ/HTML ไว้ที่ artifacts/ และข้อความบนหน้าไว้ใน log
        const hint = await readGroupPageHint(page);
        if (hint) message = `${message} หน้ากลุ่มเขียนว่า: ${hint}`;
        await capturePostFailureArtifacts({
          page,
          userLabel,
          groupId: gID,
          reason: 'no_composer_no_join',
          jobId: options.jobId,
          assignmentId: options.assignmentId,
        });
      }
      options.membership = { state: canPost ? 'member' : state, message, visitor: state === 'visitor' };
      if (!canPost) console.log(`👥 [${userLabel}] กลุ่ม ${gID}: ${message}`);
      if (!canPost && state !== 'joined') return false;
    }

    let composerDialog!: Locator;
    let captionEditor!: Locator;
    let composerReady = false;
    let lastFailReason = 'no_composer_open';

    for (let attempt = 0; attempt < MAX_COMPOSER_OPEN_ATTEMPTS && !composerReady; attempt++) {
      if (attempt > 0) {
        console.log(
          `🔄 [${userLabel}] เปิดช่องโพสต์ใหม่ ครั้งที่ ${attempt + 1}/${MAX_COMPOSER_OPEN_ATTEMPTS} (หน้ากลุ่ม ${gID})`
        );
        await humanPause(page, 4000, 9000);
        await page.goto(groupUrl, { waitUntil: 'domcontentloaded' });
        await dismissCommonFacebookPopups(page);
        await page.waitForTimeout(500);
      }

      let clickedWithoutToast = false;
      for (let tr = 0; tr < MAX_TOAST_RELOAD_AFTER_CLICK; tr++) {
        await dismissTechnicalErrorToast(page);
        const postTrigger = page.locator(postTriggerSel).first();
        if (!(await postTrigger.isVisible({ timeout: 12000 }))) {
          lastFailReason = 'no_composer_trigger';
          clickedWithoutToast = false;
          break;
        }
        await postTrigger.scrollIntoViewIfNeeded().catch(() => {});
        await humanPause(page, 280, 650);
        await humanClick(page, postTrigger);
        await dismissCommonFacebookPopups(page);
        await page.waitForTimeout(800);
        await dismissTechnicalErrorToast(page);
        await page.waitForTimeout(400);

        if (await hasTechnicalErrorToast(page)) {
          console.log(
            `⚠️ [${userLabel}] Pop-up ข้อผิดพลาดทางเทคนิค — รีเฟรชหน้ากลุ่ม (${tr + 1}/${MAX_TOAST_RELOAD_AFTER_CLICK})`
          );
          await page.reload({ waitUntil: 'domcontentloaded' });
          await dismissCommonFacebookPopups(page);
          await page.waitForTimeout(700);
          continue;
        }
        clickedWithoutToast = true;
        break;
      }

      if (!clickedWithoutToast) {
        await page.keyboard.press('Escape').catch(() => {});
        continue;
      }

      try {
        composerDialog = await waitForCreatePostDialog(page);
      } catch {
        lastFailReason = 'no_create_post_dialog';
        console.log(`⚠️ [${userLabel}] ยังไม่เห็น dialog สร้างโพสต์ — ลองรอบถัดไป`);
        await page.keyboard.press('Escape').catch(() => {});
        continue;
      }

      if (options.postAsPageName && !(await composerPostsAs(composerDialog, options.postAsPageName))) {
        options.skipReason = `ไม่ได้โพสต์ในนามเพจ ${options.postAsPageName} — หน้าสร้างโพสต์ขึ้นชื่ออื่น`;
        console.log(`❌ [${userLabel}] ${options.skipReason}`);
        await page.keyboard.press('Escape').catch(() => {});
        return false;
      }

      captionEditor = await pickComposerEditorInDialog(composerDialog);
      if (await editorAnchoredInCommentUI(captionEditor)) {
        lastFailReason = 'composer_points_to_comment';
        console.log(
          `⚠️ [${userLabel}] ช่องพิมพ์ดูเป็นความคิดเห็นใต้โพสต์ — ปิดแล้วรีเฟรชหน้ากลุ่ม`
        );
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(400);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await dismissCommonFacebookPopups(page);
        await page.waitForTimeout(600);
        continue;
      }

      await captionEditor.waitFor({ state: 'visible', timeout: 12000 });
      await focusComposerSafely(page, composerDialog, captionEditor, userLabel);
      await page.waitForTimeout(500);

      if (await hasTechnicalErrorToast(page)) {
        lastFailReason = 'tech_error_after_dialog';
        console.log(`⚠️ [${userLabel}] ขึ้น toast หลังโฟกัส composer — รีเฟรช`);
        await page.keyboard.press('Escape').catch(() => {});
        await page.reload({ waitUntil: 'domcontentloaded' });
        await dismissCommonFacebookPopups(page);
        await page.waitForTimeout(600);
        continue;
      }

      if (await editorAnchoredInCommentUI(captionEditor)) {
        lastFailReason = 'comment_ui_after_focus';
        await page.keyboard.press('Escape').catch(() => {});
        await page.reload({ waitUntil: 'domcontentloaded' });
        await dismissCommonFacebookPopups(page);
        await page.waitForTimeout(600);
        continue;
      }

      composerReady = true;
    }

    if (!composerReady) {
      console.log(`❌ [${userLabel}] เปิด composer ไม่สำเร็จ (${lastFailReason}) กลุ่ม ${gID}`);
      await page.keyboard.press('Escape').catch(() => {});
      await capturePostFailureArtifacts({
        page,
        userLabel,
        groupId: gID,
        reason: lastFailReason,
        jobId: options.jobId,
        assignmentId: options.assignmentId,
      });
      return false;
    }

    await page.waitForTimeout(200);

    /** แนบรูปก่อนพิมพ์ caption (การพิมพ์จะโฟกัส composer ใหม่อยู่แล้ว) */
    let imageAttached = false;
    if (postItem.imagePath) {
      imageAttached = await uploadImageToComposer(page, composerDialog, postItem.imagePath, userLabel);
    }

    let fullCaption = postItem.caption || '';
    if (postItem.apply_link && blacklistGroups.length > 0 && !blacklistGroups.includes(gID)) {
      const escapedLink = postItem.apply_link.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const hasSameLink = new RegExp(escapedLink, 'i').test(fullCaption);
      const hasApplyLine = /(?:^|\n)\s*(?:👉\s*)?(?:หรือ)?สมัครงานได้ที่\s*:?\s*/i.test(fullCaption);
      if (!hasSameLink && !hasApplyLine) {
        /** รูปแบบเดียวกับสคริปต์ Master Bot เดิม (user1.json) */
        fullCaption += `\n\n👉 หรือสมัครงานได้ที่: ${postItem.apply_link}`;
      }
    }

    // บัญชีทดลอง (29 พ.ย. 2569): โพสต์แค่รูป แคปชันไปคอมเมนต์ใต้โพสต์ · แนบรูปไม่ได้/ไม่มีแคปชัน = โพสต์แบบเดิม
    // ใบสั่ง "ข้อความสั้น + คอมเมนต์" จาก Jarvis (8 ธ.ค. 2569): ข้อความสั้นในโพสต์ (มีรูปหรือไม่ก็ได้) แคปชันเต็ม (ลิงก์ของกลุ่มนี้) ไปคอมเมนต์ — ไม่ต้องเปิดสวิตช์บัญชี
    const shortText = postItem.post_text?.trim() || '';
    const shortMode = Boolean(shortText) && Boolean(options.commentReady);

    // ข้อความที่สั่งมาโพสต์ตามนั้นเป๊ะ ไม่เปลี่ยน/เติมคำต่อกลุ่ม (เจ้าของ 11 ธ.ค. 2569 "สั่งอะไรมาก็ไม่ต้องเปลี่ยนคำ")
    // เดิมเติมคำปิดท้าย เช่น "ยินดีตอบคำถามครับ" — OPL6910100 ข้อความ 114 ตัวกลายเป็น 133 เกินที่ใส่พื้นหลังสีได้ ใบถูกตีกลับ
    const split = captionComment.splitCaption({
      enabled: Boolean(options.captionToComment) || shortMode,
      imageAttached,
      caption: fullCaption,
      shortText: shortMode ? shortText : '',
    });
    const commentText = split.commentText;
    if (commentText) {
      fullCaption = split.postText;
      console.log(`🖼️ [${userLabel}] ${fullCaption ? 'โพสต์ข้อความสั้น' : 'โพสต์รูปอย่างเดียว'} แคปชันจะไปอยู่ในคอมเมนต์`);
    } else if (shortText && !options.commentReady) {
      console.log(`📝 [${userLabel}] ใบสั่งแบบข้อความสั้น + คอมเมนต์ แต่เครื่องนี้คอมเมนต์ภายหลังไม่ได้ — โพสต์แคปชันเต็มแทน`);
    } else if (options.captionToComment || shortText) {
      console.log(`📝 [${userLabel}] ${imageAttached ? 'งานนี้ไม่มีแคปชัน' : 'แนบรูปไม่สำเร็จ'} — โพสต์แบบมีแคปชันตามเดิม`);
    }

    // พื้นหลังสี — ข้อความสั้นที่ไม่มีรูปเท่านั้น (Facebook ใส่พื้นหลังกับรูปไม่ได้ และรับข้อความไม่เกิน 130 ตัว)
    // ใบสั่งเลือกสีไว้แต่ใส่ไม่ได้ = ไม่กดโพสต์ ส่งเหตุกลับ (Jarvis 11 ธ.ค. 2569 "อย่าโพสต์เป็นข้อความเปล่าเงียบ ๆ")
    // เลือกสีตอนช่องยังว่าง: 11 ธ.ค. 2569 ดูหน้าจริง ช่องว่างมีปุ่ม "แสดงตัวเลือกพื้นหลัง" + สี 1–8
    // แต่หลังวางข้อความหลายบรรทัด Facebook ซ่อนปุ่มนี้ (OPL6910100 หาปุ่มไม่เจอ)
    const skipForBackground = async (blocked: string | null, issue: string): Promise<false> => {
      options.skipReason = `${postBackground.BG_FAIL_PREFIX} ${blocked ?? postBackground.BG_PICK_FAILED}`;
      options.skipDetail = issue;
      console.log(`❌ [${userLabel}] ${options.skipReason} (${issue})`);
      await capturePostFailureArtifacts({
        page,
        userLabel,
        groupId: gID,
        reason: `post_bg_failed:${issue.slice(0, 120)}`,
        jobId: options.jobId,
        assignmentId: options.assignmentId,
      });
      await discardComposer(page, composerDialog, userLabel);
      return false;
    };
    /** สีของกล่องข้อความก่อนใส่พื้นหลัง — undefined = ไม่ได้ใส่พื้นหลัง */
    let bgPlainLook: string | null | undefined;
    if (postItem.post_bg) {
      // blocked = เหตุที่คนอ่านเข้าใจได้เลย · กดเลือกสีไม่สำเร็จ = เหตุกลาง ๆ ให้คน ส่วนชื่อปุ่มที่เห็นเก็บใน skipDetail
      const blocked = postBackground.backgroundBlockReason({ bg: postItem.post_bg, imageAttached, text: fullCaption });
      if (blocked) return await skipForBackground(blocked, blocked);
      const applied = await applyPostBackground(page, composerDialog, postItem.post_bg, userLabel).catch((e) => ({
        issue: `ใส่พื้นหลังไม่สำเร็จ: ${String(e?.message || e).slice(0, 160)}`,
        plainLook: null,
      }));
      if (applied.issue) return await skipForBackground(null, applied.issue);
      bgPlainLook = applied.plainLook;
    }

    await focusComposerSafely(page, composerDialog, captionEditor, userLabel);
    // คัดลอกแล้ววางแบบคน (10 พ.ย. 2569) — วางไม่ได้หรือวางแล้วไม่ตรง ค่อยพิมพ์ทีละบรรทัดแบบเดิม
    // โพสต์รูปอย่างเดียว (ใบสั่ง Jarvis "รูปอย่างเดียว" · 17 พ.ย. 2569) = ไม่พิมพ์อะไรเลย
    if (fullCaption.trim() && !(await pasteCaption(page, captionEditor, fullCaption, userLabel))) {
      console.log(`✍️ [${userLabel}] กำลังพิมพ์ Caption ใน dialog โพสต์...`);
      await focusComposerSafely(page, composerDialog, captionEditor, userLabel);
      const lines = fullCaption.split('\n');
      for (const line of lines) {
        if (line.trim() !== '') {
          await humanType(page, line);
        }
        await page.keyboard.press('Shift+Enter');
        await humanPause(page, 50, 140);
      }
    }

    await humanReviewBeforePost(page);

    const closePreviewBtn = composerDialog
      .locator(
        'div[aria-label="ลบพรีวิวลิงก์ออกจากโพสต์ของคุณ"], div[aria-label="Remove link preview from your post"]'
      )
      .first();

    if (await closePreviewBtn.isVisible()) {
      console.log(`🎯 [${userLabel}] พบ Link Preview! กำลังกดปิด...`);
      await humanClick(page, closePreviewBtn);
      await humanPause(page, 1400, 2800);
    }

    const currentText = await captionEditor.innerText();
    if (currentText.length < fullCaption.length * 0.5) {
      console.log('⚠️ ข้อความหล่นหาย พิมพ์ใหม่ทีละบรรทัด...');
      await focusComposerSafely(page, composerDialog, captionEditor, userLabel);
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await humanPause(page, 200, 500);
      for (const line of fullCaption.split('\n')) {
        if (line.trim() !== '') await humanType(page, line);
        await page.keyboard.press('Shift+Enter');
        await humanPause(page, 50, 120);
      }
      await humanPause(page, 600, 1200);
    }

    // ข้อความอยู่ครบแล้ว — พื้นหลังที่เลือกไว้ต้องยังอยู่ (Facebook ปลดพื้นหลังเองเมื่อข้อความไม่เข้าเงื่อนไข)
    if (bgPlainLook !== undefined) {
      const look = await composerLook(composerDialog);
      if (!look || look === bgPlainLook) {
        return await skipForBackground(null, 'วางข้อความแล้วพื้นหลังหลุด กล่องข้อความกลับเป็นสีปกติ');
      }
    }

    const postBtn = composerDialog.locator(POST_BTN_IN_DIALOG_SEL).last();

    let postReady = false;
    const postBtnDeadline = Date.now() + 26000;
    while (Date.now() < postBtnDeadline) {
      if (await postBtn.isEnabled().catch(() => false)) {
        postReady = true;
        break;
      }
      await page.waitForTimeout(450);
    }

    if (postReady) {
      await humanPause(page, 400, 1100);
      const noticesBeforeClick = await readVisibleFacebookNotices(page);
      await humanClick(page, postBtn);
      console.log(`📨 [${userLabel}] กดโพสต์แล้ว รอ Facebook รับ: ${postItem.title}`);
      const rejection = await waitForPostAccepted(page, composerDialog, userLabel, noticesBeforeClick);
      if (rejection) {
        options.postError = rejection;
        await capturePostFailureArtifacts({
          page,
          userLabel,
          groupId: gID,
          reason: `post_rejected:${rejection.slice(0, 120)}`,
          jobId: options.jobId,
          assignmentId: options.assignmentId,
        });
        await closeComposerDialogAfterPost(page, composerDialog, userLabel);
        await dismissPostComposerOverlays(page, userLabel);
        return false;
      }
      console.log(`✅ [${userLabel}] Facebook รับโพสต์แล้ว: ${postItem.title}`);
      await closeComposerDialogAfterPost(page, composerDialog, userLabel);
      await dismissCommonFacebookPopups(page);
      await dismissPostComposerOverlays(page, userLabel);
      await page.waitForTimeout(2000);
      /** ชื่อกลุ่มจาก h1 ตอนเข้าหน้า — ใช้ก่อน saveToSheet เพื่อไม่ให้ locator หลังโพสต์ค้าง */
      const groupNameForLog = normalizeGroupName(groupName);
      console.log(`🔗 [${userLabel}] เริ่มเก็บลิงก์โพสต์ (Sheet + Log)...`);
      const postLogOpts =
        options.assignmentId || options.jobId || options.userId
          ? {
              assignmentId: options.assignmentId,
              userId: options.userId,
              jobId: options.jobId,
              groupId: options.groupId || gID,
              captionComment: commentText || undefined,
              asPageId: options.postAsPageId,
            }
          : undefined;
      try {
        await Promise.race([
          saveToSheet(page, request, gID, posterName, postItem, groupNameForLog, memberCount, sheetUrl, postLogOpts),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error(`เก็บลิงก์/บันทึก Sheet เกิน ${SAVE_TO_SHEET_MAX_MS}ms`)), SAVE_TO_SHEET_MAX_MS)
          ),
        ]);
      } catch (e) {
        console.warn(
          `⚠️ [${userLabel}] ${(e as Error).message} — ข้ามไปกลุ่มถัดไป (โพสต์บน Facebook น่าจะสำเร็จแล้ว)`
        );
      }
      if (commentText) {
        options.captionComment = await commentCaptionRightAway(page, options, gID, commentText, userLabel, fullCaption.trim() ? 'short_text' : 'image_only');
      }
      return true;
    }

    console.log(`❌ [${userLabel}] ปุ่มโพสต์ใน dialog ไม่พร้อม — ปิด dialog แล้วไปกลุ่มถัดไป`);
    await closeComposerDialogAfterPost(page, composerDialog, userLabel);
    await capturePostFailureArtifacts({
      page,
      userLabel,
      groupId: gID,
      reason: 'post_button_disabled_or_missing',
      jobId: options.jobId,
      assignmentId: options.assignmentId,
    });
    return false;
  } catch (e) {
    const errMsg = (e as Error).message;
    console.log(`❌ [${userLabel}] พลาดกลุ่ม ${gID}: ${errMsg}`);
    try {
      await capturePostFailureArtifacts({
        page,
        userLabel,
        groupId: gID,
        reason: `exception:${errMsg.slice(0, 120)}`,
        jobId: options.jobId,
        assignmentId: options.assignmentId,
      });
    } catch {
      /* ignore artifact errors */
    }
    return false;
  }
}

async function dismissCommonFacebookPopups(page: Page): Promise<void> {
  const selectors = [
    'button:has-text("ไม่ใช่ตอนนี้")',
    'button:has-text("Not now")',
    'button:has-text("ตกลง")',
    'button:has-text("OK")',
    '[aria-label="ปิด"]',
    '[aria-label="Close"]',
  ];
  for (const sel of selectors) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible({ timeout: 1200 }).catch(() => false)) {
      await btn.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
  }
}
