import type { Locator, Page } from '@playwright/test';
import { pasteCaption } from './pasteCaption';
import { safePageWait } from './collectPostComments';

/**
 * คอมเมนต์แคปชันใต้โพสต์ตัวเอง (โพสต์รูปอย่างเดียว · server/caption-comment.js · 29 พ.ย. 2569)
 * ต้องอยู่บนหน้าโพสต์แล้ว (เปิดลิงก์โพสต์) · ใช้ช่อง "เขียนความคิดเห็น" ช่องบนสุดของโพสต์ ไม่ใช่ช่องตอบกลับของคอมเมนต์อื่น
 * คืน posted=true เมื่อกดส่งแล้ว (แม้ยังไม่เห็นบนหน้า — กันคอมเมนต์ซ้ำ) · posted=false = ยังไม่ได้ส่ง ลองรอบหน้าได้
 */
const COMMENT_BOX = [
  'div[contenteditable="true"][role="textbox"][aria-label^="เขียนความคิดเห็น"]',
  'div[contenteditable="true"][role="textbox"][aria-label^="แสดงความคิดเห็น"]',
  'div[contenteditable="true"][role="textbox"][aria-label^="Write a comment" i]',
  'div[contenteditable="true"][role="textbox"][aria-label^="Comment as" i]',
].join(', ');

/** ปุ่ม "แสดงความคิดเห็น" ใต้โพสต์ — ชื่อจริงบนหน้าโพสต์กลุ่ม (ดู 11 ธ.ค. 2569) คือ "แสดงความคิดเห็นต่อโพสต์ของ <ชื่อ>" ไม่ใช่คำเดียว */
const COMMENT_BUTTON_NAME = /^(แสดงความคิดเห็น|ความคิดเห็น|Comment|Leave a comment)$|^แสดงความคิดเห็นต่อโพสต์ของ |^Comment on /i;

/** เวลารอช่องคอมเมนต์โผล่ — หน้าโพสต์รูปเปิดเป็นป๊อปและวาดส่วนคอมเมนต์ทีหลัง */
const COMMENT_BOX_WAIT_MS = 15000;

async function visibleWithin(loc: Locator, ms: number): Promise<boolean> {
  // isVisible({ timeout }) ของ Playwright ไม่รอ (ตัวเลือกนี้ถูกเมิน) — ต้อง waitFor
  return loc.waitFor({ state: 'visible', timeout: ms }).then(() => true).catch(() => false);
}

async function findCommentBox(page: Page): Promise<Locator | null> {
  // หน้าโพสต์มักเปิดเป็นหน้าต่างโพสต์ — หาช่องในหน้าต่างก่อน ไม่ไปโดนช่องของโพสต์อื่นในฟีดข้างหลัง
  // 11 ธ.ค. 2569: ช่องมีอยู่จริง ("เขียนความคิดเห็นที่แสดงต่อสาธารณะ...") แต่เดิมเช็กทันทีโดยไม่รอ ได้ "ไม่เจอช่องคอมเมนต์" ทั้งที่โพสต์ขึ้นแล้ว
  const anyBox = page.locator(COMMENT_BOX).first();
  await visibleWithin(anyBox, COMMENT_BOX_WAIT_MS);
  const dialog = page.locator('div[role="dialog"]').filter({ has: page.locator(COMMENT_BOX) }).last();
  const scope = (await dialog.count().catch(() => 0)) ? dialog : page.locator('body');
  const box = scope.locator(COMMENT_BOX).first();
  if (await visibleWithin(box, 2000)) return box;
  // บางหน้าต้องกดปุ่ม "แสดงความคิดเห็น" ใต้โพสต์ก่อน ช่องพิมพ์ถึงจะโผล่
  const postScope = (await page.locator('div[role="dialog"]').count().catch(() => 0)) ? page.locator('div[role="dialog"]').last() : page.locator('body');
  const btn = postScope.getByRole('button', { name: COMMENT_BUTTON_NAME }).first();
  if (await visibleWithin(btn, 3000)) {
    await btn.click({ timeout: 5000 }).catch(() => {});
    await safePageWait(page, 1200);
    const after = page.locator(COMMENT_BOX).first();
    if (await visibleWithin(after, 6000)) return after;
  }
  return null;
}

export async function commentCaptionOnPost(
  page: Page,
  text: string,
  userLabel: string
): Promise<{ posted: boolean; note: string | null }> {
  let sent = false;
  try {
    const box = await findCommentBox(page);
    if (!box) return { posted: false, note: 'ไม่เจอช่องคอมเมนต์ใต้โพสต์ (โพสต์อาจยังรออนุมัติ หรือกลุ่มปิดคอมเมนต์)' };
    await box.scrollIntoViewIfNeeded().catch(() => {});
    await box.click({ timeout: 5000 });
    await safePageWait(page, 700);
    if (!(await pasteCaption(page, box, text, userLabel))) {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await box.pressSequentially(lines[i], { delay: 25 });
        if (i < lines.length - 1) await page.keyboard.press('Shift+Enter');
      }
    }
    await safePageWait(page, 900);
    await page.keyboard.press('Enter');
    sent = true;
    await safePageWait(page, 4000);
    const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 30) ?? '';
    const seen = firstLine
      ? await page.locator('body').innerText({ timeout: 5000 }).then((t) => t.includes(firstLine)).catch(() => false)
      : true;
    console.log(`💬 [${userLabel}] คอมเมนต์แคปชันใต้โพสต์แล้ว${seen ? '' : ' (ยังไม่เห็นบนหน้า)'}`);
    return { posted: true, note: seen ? null : 'กดส่งคอมเมนต์แล้ว แต่ยังไม่เห็นบนหน้า' };
  } catch (e) {
    const msg = String((e as Error).message || e).slice(0, 200);
    return { posted: sent, note: sent ? `กดส่งแล้วแต่หน้าเว็บมีปัญหา: ${msg}` : msg };
  }
}
