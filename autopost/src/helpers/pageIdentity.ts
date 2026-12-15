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

/**
 * ปุ่มสลับบนหน้าเพจ (ดูจริงใน Chrome 15 ธ.ค. 2569): แถบกลางหน้า "สลับเลย" · แถบซ้าย "สลับ" — กดแล้วสลับทันที ไม่มีถามยืนยัน
 * ขึ้น toast "สลับเป็น … แล้ว" พร้อมปุ่ม "ยกเลิก" (ห้ามกด)
 */
const SWITCH_NOW = /^\s*(สลับเลย|Switch now)\s*$/i;
const SWITCH_ANY = /^\s*(สลับ|Switch)\s*$/i;
/** แถบกลางหน้าที่โผล่เฉพาะตอนยังใช้บัญชีส่วนตัว: "สลับไปใช้เพจ … เพื่อเริ่มจัดการ" */
const SWITCH_BANNER = /สลับไปใช้เพจ|Switch into .+ Page/i;

/**
 * กำลังใช้งานในนามเพจไหน — Facebook ไทยพาไป web.facebook.com คุกกี้อาจอยู่โดเมนนั้น ไม่ใช่ www
 * รอบจริงแรก (15 ธ.ค. 2569 RM009) อ่านแค่ www จึงเห็นว่ายังไม่สลับทั้งที่อาจสลับแล้ว → อ่านทุกโดเมนของ facebook
 */
async function actingAsId(page: Page): Promise<string | null> {
  const cookies = await page.context().cookies().catch(() => []);
  return cookies.find((c) => c.name === 'i_user' && /(^|\.)facebook\.com$/i.test(c.domain.replace(/^\./, '')))?.value ?? null;
}

/** ชื่อเพจ = h1 ในเนื้อหาหลัก (แถบซ้าย "จัดการเพจ" ก็เป็นหัวข้อ — รอบแรกอ่านได้ "จัดการเพจ" แทนชื่อเพจ) */
async function readPageName(page: Page): Promise<string> {
  const heads = await page.locator('[role="main"] h1, h1').allInnerTexts().catch(() => [] as string[]);
  const name = heads.map((h) => h.replace(/\s+/g, ' ').trim()).find((h) => h && !/^(จัดการเพจ|จัดการ|Manage Page)$/i.test(h));
  return name ?? '';
}

/** ลิงก์/ปุ่มที่เห็นเฉพาะตอนใช้ในนามเพจ (ดูจริง 15 ธ.ค. 2569: บัญชีส่วนตัวเห็น "แดชบอร์ดครีเอเตอร์" สีจาง "ติดตาม" "ค้นหา" แทน) */
const PAGE_ONLY_BUTTON = /^\s*(แดชบอร์ดธุรกิจ|แดชบอร์ดมืออาชีพ|Professional dashboard|Business dashboard)\s*$/i;

/** ดูจากหน้าจอว่าใช้ในนามเพจแล้ว: ไม่มีแถบ/ปุ่มสลับ และเห็นปุ่มที่มีเฉพาะเพจ (หน้าโหลดไม่ขึ้นก็ไม่นับว่าสลับแล้ว) */
async function actingAsPageOnScreen(page: Page): Promise<boolean> {
  const banner = await page.getByText(SWITCH_BANNER).first().isVisible({ timeout: 3000 }).catch(() => false);
  const btn = await page.getByRole('button', { name: SWITCH_ANY }).first().isVisible({ timeout: 1000 }).catch(() => false);
  const pageOnly = await page
    .getByRole('link', { name: PAGE_ONLY_BUTTON })
    .or(page.getByRole('button', { name: PAGE_ONLY_BUTTON }))
    .first()
    .isVisible({ timeout: 5000 })
    .catch(() => false);
  return !banner && !btn && pageOnly;
}

/** สลับเป็นเพจ แล้วคืนชื่อเพจ (ใช้ตรวจชื่อผู้โพสต์ในหน้าสร้างโพสต์) · ไม่สำเร็จ = throw */
export async function switchToPage(page: Page, pageId: string, userLabel: string): Promise<ActivePage> {
  const open = async () => {
    await page.goto(`https://www.facebook.com/profile.php?id=${pageId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForTimeout(4000);
  };
  await open();
  const name = await readPageName(page);

  if ((await actingAsId(page)) !== pageId) {
    console.log(`🔀 [${userLabel}] สลับเป็นเพจ "${name || pageId}"`);
    const now = page.getByRole('button', { name: SWITCH_NOW }).first();
    const any = page.getByRole('button', { name: SWITCH_ANY }).first();
    const btn = (await now.isVisible({ timeout: 10_000 }).catch(() => false)) ? now : any;
    if (!(await btn.isVisible({ timeout: 5000 }).catch(() => false))) {
      throw new Error(`สลับเป็นเพจ ${name || pageId} ไม่ได้ — ไม่เจอปุ่มสลับ บัญชีนี้อาจไม่ได้เป็นแอดมินเพจ`);
    }
    await btn.click();
    // รอคุกกี้ของเพจ แล้วเปิดหน้าเพจใหม่ดูด้วยตาอีกชั้น
    for (let i = 0; i < 15 && (await actingAsId(page)) !== pageId; i++) await page.waitForTimeout(1000);
    await open();
  }

  // ยืนยันได้ทางใดทางหนึ่ง (คุกกี้ หรือหน้าจอ) · ด่านสุดท้ายอยู่ที่หน้าสร้างโพสต์ต้องขึ้นชื่อเพจ (composerPostsAs)
  const byCookie = (await actingAsId(page)) === pageId;
  const byScreen = byCookie || (await actingAsPageOnScreen(page));
  if (!byCookie && !byScreen) {
    throw new Error(`สลับเป็นเพจ ${name || pageId} ไม่สำเร็จ — หน้าเพจยังขึ้นปุ่มสลับ (ยังใช้บัญชีส่วนตัวอยู่)`);
  }
  if (!byCookie) console.log(`ℹ️ [${userLabel}] ไม่เห็นคุกกี้เพจ แต่หน้าจอยืนยันว่าใช้ในนามเพจแล้ว`);
  const finalName = name || (await readPageName(page));
  if (!finalName) throw new Error(`สลับเป็นเพจ ${pageId} แล้วแต่อ่านชื่อเพจไม่ได้ — หยุดก่อน ไม่โพสต์โดยไม่รู้ชื่อผู้โพสต์`);
  console.log(`✅ [${userLabel}] ทำงานในนามเพจ "${finalName}"`);
  return { id: pageId, name: finalName };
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
