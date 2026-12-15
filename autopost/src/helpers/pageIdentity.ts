import type { Locator, Page } from '@playwright/test';

/**
 * โพสต์ในนามเพจ (เจ้าของสั่ง 15 ธ.ค. 2569: เพจ "หาพนักงานขับรถ" ลงโพสต์ทุกวันผ่าน Autopost แทนงานตั้งเวลาของ Claude)
 * บัญชีที่เป็นแอดมินเพจตั้ง post_settings.as_page_id = เลขเพจ
 * เจ้าของ 15 ธ.ค. 2569 (รอบสอง): ลงในนามตัวเองก่อนจนครบเพดาน แล้วสลับเป็นเพจลงต่ออีกเท่ากัน (postAll.spec.ts)
 * ล็อกอินทุกครั้งเริ่มในนามตัวเอง (facebookLogin → actAsPersonal) · งานอื่น (เลี้ยง เช็กกลุ่ม เก็บคอมเมนต์) ทำในนามตัวเอง
 * สลับไม่ติด = หยุดส่วนที่เหลือของรอบ ไม่โพสต์ในนามตัวเองเกินเพดาน
 */

/** เลขเพจจาก post_settings — ต้องเป็นตัวเลขล้วน (คุกกี้ i_user ของ Facebook เก็บเลขนี้) */
export function asPageIdFromSettings(postSettings: unknown): string | null {
  const raw = (postSettings as { as_page_id?: unknown } | null | undefined)?.as_page_id;
  const id = String(raw ?? '').trim();
  return /^\d{5,25}$/.test(id) ? id : null;
}

export type ActivePage = { id: string; name: string };

/** ปุ่มสลับบนหน้าเพจ: "สลับ" "สลับตอนนี้" "สลับโปรไฟล์" "Switch now" ฯลฯ */
const SWITCH_BUTTON = /^\s*(สลับ|Switch)/i;

async function actingAsId(page: Page): Promise<string | null> {
  const cookies = await page.context().cookies('https://www.facebook.com').catch(() => []);
  return cookies.find((c) => c.name === 'i_user')?.value ?? null;
}

async function readPageName(page: Page): Promise<string> {
  const h1 = await page.locator('h1').first().innerText({ timeout: 15_000 }).catch(() => '');
  return h1.replace(/\s+/g, ' ').trim();
}

/** สลับเป็นเพจ แล้วคืนชื่อเพจ (ใช้ตรวจชื่อผู้โพสต์ในหน้าสร้างโพสต์) · ไม่สำเร็จ = throw */
export async function switchToPage(page: Page, pageId: string, userLabel: string): Promise<ActivePage> {
  await page.goto(`https://www.facebook.com/profile.php?id=${pageId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.waitForTimeout(3000);
  const name = await readPageName(page);

  if ((await actingAsId(page)) !== pageId) {
    console.log(`🔀 [${userLabel}] สลับเป็นเพจ "${name || pageId}"`);
    const btn = page.getByRole('button', { name: SWITCH_BUTTON }).first();
    if (!(await btn.isVisible({ timeout: 10_000 }).catch(() => false))) {
      throw new Error(`สลับเป็นเพจ ${name || pageId} ไม่ได้ — ไม่เจอปุ่มสลับ บัญชีนี้อาจไม่ได้เป็นแอดมินเพจ`);
    }
    await btn.click();
    // บางครั้ง Facebook ถามยืนยันอีกชั้น
    const confirm = page.locator('[role="dialog"]').getByRole('button', { name: SWITCH_BUTTON }).first();
    if (await confirm.isVisible({ timeout: 5000 }).catch(() => false)) await confirm.click();
    await page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(5000);
  }

  if ((await actingAsId(page)) !== pageId) {
    throw new Error(`สลับเป็นเพจ ${name || pageId} ไม่สำเร็จ — Facebook ยังใช้บัญชีส่วนตัวอยู่`);
  }
  if (!name) throw new Error(`สลับเป็นเพจ ${pageId} แล้วแต่อ่านชื่อเพจไม่ได้ — หยุดก่อน ไม่โพสต์โดยไม่รู้ชื่อผู้โพสต์`);
  console.log(`✅ [${userLabel}] ทำงานในนามเพจ "${name}"`);
  return { id: pageId, name };
}

/**
 * กลับมาใช้บัญชีตัวเอง — Facebook จำว่ากำลังใช้งานในนามเพจด้วยคุกกี้ i_user และโปรไฟล์ browser ของบอทเก็บไว้ข้ามรอบ
 * ไม่มีคุกกี้ = ใช้บัญชีตัวเองอยู่แล้ว · ลบแล้ว Facebook ยังตั้งกลับมา = throw (ไม่ทำงานต่อโดยไม่รู้ว่าเป็นใคร)
 */
export async function actAsPersonal(page: Page, userLabel: string): Promise<void> {
  if (!(await actingAsId(page))) return;
  console.log(`🔀 [${userLabel}] กลับมาใช้บัญชีตัวเอง (ก่อนหน้านี้ทำงานในนามเพจ)`);
  await page.context().clearCookies({ name: 'i_user' });
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => {});
  await page.waitForTimeout(3000);
  if (await actingAsId(page)) {
    throw new Error('กลับมาใช้บัญชีตัวเองไม่ได้ — Facebook ยังทำงานในนามเพจอยู่ หยุดก่อน');
  }
}

/** หน้าสร้างโพสต์ขึ้นชื่อเพจเป็นผู้โพสต์หรือไม่ (ดูก่อนพิมพ์ — ช่องพิมพ์ยังว่าง ชื่อที่เจอจึงเป็นชื่อผู้โพสต์) */
export async function composerPostsAs(dialog: Locator, pageName: string): Promise<boolean> {
  const text = (await dialog.innerText({ timeout: 5000 }).catch(() => '')).replace(/\s+/g, ' ');
  return text.includes(pageName.replace(/\s+/g, ' ').trim());
}
