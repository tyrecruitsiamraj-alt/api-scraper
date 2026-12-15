import type { Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { humanClick, humanPause, humanType } from './humanBehavior';
import { actAsPersonal } from './pageIdentity';

const FB_STATE_LOCK_WAIT_MS = Math.min(600_000, Math.max(60_000, Number(process.env.FB_STATE_LOCK_WAIT_MS) || 180_000));
const FB_STATE_LOCK_POLL_MS = 500;

function automaticCheckpointWaitMinutes(value?: number): number {
  return Math.max(1, value ?? (Number(process.env.FB_LOGIN_WAIT_MINUTES) || 5));
}

/** ล็อกข้ามโปรเซส — กันหลาย Playwright แย่งอ่าน/เขียน facebook-*.json พร้อมกัน */
async function acquireFacebookStateLock(statePath: string): Promise<() => Promise<void>> {
  const lockPath = `${statePath}.lock`;
  /** ต้องมีโฟลเดอร์ .auth ก่อน ไม่งั้น open(lockPath,'wx') = ENOENT (โฟลเดอร์ถูก gitignore/ไม่มีบนเครื่องใหม่) */
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true }).catch(() => {});
  /** ล็อกค้างเมื่อ worker/Chrome เด้ง — กันค้างที่หน้าโหลดนานเกิน 15 นาที */
  try {
    const st = await fs.promises.stat(lockPath).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 15 * 60 * 1000) {
      await fs.promises.unlink(lockPath).catch(() => {});
      console.warn(`[fb-session] ลบไฟล์ล็อกค้าง: ${path.basename(lockPath)} (เกิน 15 นาที)`);
    }
  } catch {
    /* ignore */
  }
  const start = Date.now();
  for (;;) {
    try {
      const fh = await fs.promises.open(lockPath, 'wx');
      try {
        await fh.writeFile(`${process.pid}\n${Date.now()}`, 'utf8');
      } finally {
        await fh.close();
      }
      return async () => {
        await fs.promises.unlink(lockPath).catch(() => {});
      };
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw e;
      if (Date.now() - start > FB_STATE_LOCK_WAIT_MS) {
        throw new Error(
          `รอล็อก session Facebook (${path.basename(lockPath)}) นานเกินไป — อาจมีบอท/Chrome อีกตัวใช้บัญชีเดียวกัน หรือลบไฟล์ ${lockPath} ถ้าค้าง`
        );
      }
      await new Promise((r) => setTimeout(r, FB_STATE_LOCK_POLL_MS));
    }
  }
}

/**
 * Login Facebook (กรณียังไม่ได้ login)
 * รองรับทั้ง royal_email และ input#email
 */
/**
 * หน้า "เลือกโปรไฟล์ที่จำไว้" (รูปโปรไฟล์ + ปุ่ม ดำเนินการต่อ / ใช้โปรไฟล์อื่น) — ขึ้นตอน session หมดอายุ
 * เดิมบอทไม่รู้จักหน้านี้ ถือว่าติดยืนยันตัวตนแล้วรอคน 5 นาที (28–29 ต.ค. 2569)
 * กด "ดำเนินการต่อ" แล้วถ้าถามรหัสผ่านก็กรอกให้ — ถ้าหลังจากนั้นขอ OTP/ยืนยันตัวตน ยังรอคนเหมือนเดิม
 * @returns true ถ้าเจอหน้านี้และกดไปแล้ว
 */
async function passSavedProfilePicker(page: Page, password: string, label: string): Promise<boolean> {
  const other = page.getByRole('button', { name: /ใช้โปรไฟล์อื่น|use another profile|log into another account/i }).first();
  const otherText = page.getByText(/ใช้โปรไฟล์อื่น|use another profile/i).first();
  const isPicker =
    (await other.isVisible({ timeout: 1500 }).catch(() => false)) ||
    (await otherText.isVisible({ timeout: 500 }).catch(() => false));
  if (!isPicker) return false;
  const cont = page.getByRole('button', { name: /^\s*(ดำเนินการต่อ|continue)\s*$/i }).first();
  const contText = page.getByText(/^\s*(ดำเนินการต่อ|continue)\s*$/i).first();
  const target = (await cont.isVisible({ timeout: 1000 }).catch(() => false)) ? cont : contText;
  if (!(await target.isVisible({ timeout: 1000 }).catch(() => false))) return false;
  console.log(`🔁${label} เจอหน้าเลือกโปรไฟล์ที่จำไว้ — กด "ดำเนินการต่อ"`);
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {}),
    humanClick(page, target),
  ]);
  await page.waitForTimeout(3000);

  // บางครั้งถามรหัสผ่านต่อ (มีแค่ช่องรหัส ไม่มีช่องอีเมล)
  const pass = page.locator('input[name="pass"], input[id="pass"], input[type="password"]').first();
  if (password && (await pass.isVisible({ timeout: 8000 }).catch(() => false))) {
    console.log(`🔑${label} หน้าเลือกโปรไฟล์ถามรหัสผ่าน — กรอกให้`);
    await humanClick(page, pass);
    await humanType(page, password);
    await humanPause(page, 400, 1000);
    const btn = page
      .locator('button[name="login"], button[type="submit"], [data-testid="royal-login-button"], [data-testid="royal_login_button"]')
      .first();
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 120_000 }).catch(() => {}),
      (await btn.isVisible().catch(() => false)) ? humanClick(page, btn) : pass.press('Enter'),
    ]);
    await page.waitForTimeout(5000);
  }
  await dismissCommonFacebookPopups(page);
  return true;
}

export async function facebookLogin(
  page: Page,
  email: string,
  password: string,
  options?: {
    userLabel?: string;
    sessionKey?: string;
    interactiveCheckpoint?: boolean;
    /** หลังบันทึก session สำเร็จ — รอให้ผู้ใช้ปิดแท็บ/หน้าต่างเอง (กัน Playwright ปิด Chrome ทันที) */
    manualCloseAfterSuccess?: boolean;
    /** เวลาสูงสุดที่รอหน้า OTP/checkpoint ในโหมดอัตโนมัติ */
    checkpointWaitMinutes?: number;
  }
): Promise<Page> {
  const keyBase = String(options?.sessionKey || options?.userLabel || email || 'default')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .toLowerCase();
  const authDir = path.join(process.cwd(), '.auth');
  const statePath = path.join(authDir, `facebook-${keyBase}.json`);

  const releaseLock = await acquireFacebookStateLock(statePath);
  try {
  let workingPage = page;
  if (workingPage.isClosed()) {
    workingPage = await workingPage.context().newPage();
  }

  console.log(
    `[fb-session] ${path.basename(statePath)} ${fs.existsSync(statePath) ? '→ โหลด cookies/localStorage' : '→ ยังไม่มีไฟล์ จะล็อกอินด้วยรหัส'}`
  );
  await restoreFacebookStorageState(workingPage, statePath);
  try {
    await workingPage.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 120_000 });
  } catch (e) {
    if (workingPage.isClosed()) {
      workingPage = await workingPage.context().newPage();
      await workingPage.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 120_000 });
    } else {
      throw e;
    }
  }
  await dismissCommonFacebookPopups(workingPage);
  const pickerLabel = options?.userLabel ? ` [${options.userLabel}]` : '';
  await passSavedProfilePicker(workingPage, password, pickerLabel);

  const emailInput = workingPage.locator(
    'input[data-testid="royal-email"], input[id="email"], input[name="email"]'
  ).first();
  const passInput = workingPage.locator(
    'input[data-testid="royal-pass"], input[id="pass"], input[name="pass"]'
  ).first();

  const isLoginFormVisible = await emailInput.isVisible({ timeout: 7000 }).catch(() => false);

  if (isLoginFormVisible) {
    const label = options?.userLabel ? ` [${options.userLabel}]` : '';
    console.log(`🔑${label} กำลังกรอกข้อมูล Login...`);
    await humanClick(workingPage, emailInput);
    await humanType(workingPage, email);
    await humanPause(workingPage, 350, 900);
    await humanClick(workingPage, passInput);
    await humanType(workingPage, password);
    await humanPause(workingPage, 400, 1100);

    const loginBtn = workingPage.locator(
      'button[data-testid="royal-login-button"], button[name="login"], [data-testid="royal_login_button"]'
    ).first();

    if (await loginBtn.isVisible().catch(() => false)) {
      await Promise.all([
        workingPage.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 120_000 }).catch(() => {}),
        humanClick(workingPage, loginBtn),
      ]);
    } else {
      await Promise.all([
        workingPage.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 120_000 }).catch(() => {}),
        passInput.press('Enter'),
      ]);
    }
    await workingPage.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
    /** รอ redirect / โหลดหน้ายืนยันตัวตน — ถ้าเช็คเร็วเกินไปจะได้ unknown แล้ว throw ปิด Chrome ทันที */
    await workingPage.waitForTimeout(5000);
    await dismissCommonFacebookPopups(workingPage);

    const authState = await waitForAuthState(workingPage, 120_000);
    if (authState === 'logged_in') {
      /* พร้อมบันทึก session */
    } else if (await hasFacebookLoginErrorVisible(workingPage)) {
      throw new Error(
        'Facebook แจ้งว่าอีเมลหรือรหัสผ่านไม่ถูกต้อง — แก้ไขใน User แล้วลองใหม่'
      );
    } else {
      const waitMin = options?.interactiveCheckpoint ? 40 : automaticCheckpointWaitMinutes(options?.checkpointWaitMinutes);
      console.log(
        `⚠️${label} หลังล็อกอินยังไม่เข้าฟีด — อาจเป็นหน้ายืนยันตัวตน/ความปลอดภัย (ดูใน Chrome)\n` +
          `   รอสูงสุด ~${waitMin} นาที กรุณาทำขั้นตอนในเบราว์เซอร์ให้ครบ (อย่าปิดจนกว่าจะเห็นฟีดหรือระบบแจ้งให้ปิด)`
      );
      const ok = await waitUntilLoggedIn(workingPage, waitMin * 60_000);
      if (!ok) {
        throw new Error(
          'ยังไม่ผ่านการยืนยันตัวตนหรือล็อกอินไม่สำเร็จ — ทำในหน้าต่าง Chrome ให้จบแล้วกดล็อกอิน Facebook อีกครั้ง'
        );
      }
    }
  }
  else {
    const label = options?.userLabel ? ` [${options.userLabel}]` : '';
    console.log(`✅${label} พบ session เดิมแล้ว ตรวจสอบสถานะก่อนโพสต์...`);
    let authState = await waitForAuthState(workingPage, 45_000);
    if (authState === 'checkpoint') {
      const waitMin = options?.interactiveCheckpoint ? 40 : automaticCheckpointWaitMinutes(options?.checkpointWaitMinutes);
      console.log(
        `⚠️${label} พบหน้า verify/checkpoint (session) — ทำใน Chrome ให้ครบ (รอสูงสุด ~${waitMin} นาที)`
      );
      const ok = await waitUntilLoggedIn(workingPage, waitMin * 60_000);
      if (!ok) {
        throw new Error('ยังไม่ผ่านการยืนยันตัวตน (verify/checkpoint) กรุณายืนยันให้เสร็จก่อน');
      }
    } else if (authState !== 'logged_in') {
      await workingPage.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });
      await dismissCommonFacebookPopups(workingPage);
      await workingPage.waitForTimeout(3000);
      await passSavedProfilePicker(workingPage, password, label);
      authState = await waitForAuthState(workingPage, 45_000);
      if (authState === 'logged_in') {
        /* ok */
      } else if (await hasFacebookLoginErrorVisible(workingPage)) {
        throw new Error('session หมดหรือบัญชีต้องล็อกอินใหม่ — ใช้ปุ่มล็อกอิน Facebook ใน Users');
      } else {
        const waitMin = options?.interactiveCheckpoint ? 40 : automaticCheckpointWaitMinutes(options?.checkpointWaitMinutes);
        console.log(
          `⚠️${label} session เดิมไม่พร้อม — อาจต้องยืนยันตัวตน (รอ ~${waitMin} นาที)`
        );
        const ok = await waitUntilLoggedIn(workingPage, waitMin * 60_000);
        if (!ok) {
          throw new Error(
            'session หมดอายุหรือยังไม่ผ่านการยืนยัน — ใช้ปุ่มล็อกอิน Facebook ใน Users แล้วทำขั้นตอนใน Chrome ให้ครบ'
          );
        }
      }
    }
    console.log(`✅${label} พร้อมโพสต์ต่อ`);
  }

  // ทุกงานเริ่มในนามบัญชีตัวเอง — รอบก่อนอาจสลับเป็นเพจค้างไว้ในโปรไฟล์ browser (pageIdentity.ts)
  await actAsPersonal(workingPage, options?.userLabel || 'facebook');
  await fs.promises.mkdir(authDir, { recursive: true }).catch(() => {});
  await workingPage.context().storageState({ path: statePath }).catch(() => {});

  if (options?.manualCloseAfterSuccess && !workingPage.isClosed()) {
    const label = options?.userLabel ? ` [${options.userLabel}]` : '';
    console.log(
      `ℹ️${label} เข้าฟีดและบันทึก session แล้ว — ตรวจสอบใน Chrome ได้ จากนั้นปิดแท็บหรือหน้าต่างนี้เมื่อพร้อม (สคริปต์จะจบเมื่อคุณปิด จะไม่ปิด Chrome แทนคุณ)`
    );
    /** ไม่ใช้ timeout: 0 — บางเวอร์ชัน Playwright ถือเป็นค่า default ของเทสต์ */
    await workingPage.waitForEvent('close', { timeout: 48 * 60 * 60 * 1000 }).catch(() => {});
  }

  return workingPage;
  } finally {
    await releaseLock();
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
      await page.waitForTimeout(500);
    }
  }
}

type PlaywrightStorageStateFile = {
  cookies?: Array<Record<string, unknown>>;
  origins?: Array<{ origin?: string; localStorage?: Array<{ name: string; value: string }> }>;
};

function isFacebookRelatedCookieDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  return (
    d.includes('facebook.com') ||
    d.includes('fbcdn.net') ||
    d.includes('fb.com') ||
    d.includes('messenger.com')
  );
}

function isFacebookRelatedOrigin(origin: string): boolean {
  return /facebook\.com|messenger\.com|fb\.com/i.test(origin);
}

/**
 * คืนค่า session จากไฟล์ที่บันทึกด้วย context.storageState()
 * ต้องใส่ทั้ง cookies และ localStorage (เช่น key Session) — ถ้าใส่แค่ cookies มักโดนหน้า Login แม้ session ยังใช้ได้
 */
async function restoreFacebookStorageState(page: Page, statePath: string): Promise<void> {
  try {
    // โปรไฟล์ Chrome ถาวรที่ล็อกอินอยู่แล้ว — ไม่ต้องใส่คุกกี้จากไฟล์ทับ และไม่ต้องเปิด/โหลดหน้าซ้ำ (เหมือนคนเปิด Chrome ตัวเอง)
    const live = await page.context().cookies('https://www.facebook.com').catch(() => []);
    if (live.some((c) => c.name === 'c_user')) {
      console.log('[fb-session] โปรไฟล์ Chrome ของบัญชีนี้ล็อกอินอยู่แล้ว');
      return;
    }
    if (!fs.existsSync(statePath)) return;
    const raw = await fs.promises.readFile(statePath, 'utf-8');
    const parsed = JSON.parse(raw) as PlaywrightStorageStateFile;
    const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
    const fbCookies = cookies.filter((c) => isFacebookRelatedCookieDomain(String(c.domain || ''))) as any[];
    if (fbCookies.length > 0) {
      await page.context().addCookies(fbCookies);
    }
    const origins = Array.isArray(parsed.origins) ? parsed.origins : [];
    for (const o of origins) {
      const origin = String(o.origin || '').trim();
      const items = Array.isArray(o.localStorage) ? o.localStorage : [];
      if (!origin || items.length === 0 || !isFacebookRelatedOrigin(origin)) continue;
      const url = origin.endsWith('/') ? origin : `${origin}/`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => {});
      await page.evaluate((entries) => {
        for (const it of entries) {
          try {
            localStorage.setItem(String(it.name), String(it.value));
          } catch {
            /* quota / sandbox */
          }
        }
      }, items);
      /** โหลดรอบเดียวหลังใส่ localStorage — ลดรีเฟรชซ้ำที่มักรบกวนหน้ายืนยันตัวตน */
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => {});
    }
  } catch {
    // ignore invalid state file
  }
}

type AuthState = 'logged_in' | 'checkpoint' | 'login_form' | 'unknown';

/** ข้อความที่มักโผล่เมื่อรหัสผิด — ใช้กันหลงกับหน้ายืนยันตัวตน */
async function hasFacebookLoginErrorVisible(page: Page): Promise<boolean> {
  const t = await page.locator('body').innerText().catch(() => '');
  return /incorrect password|wrong password|doesn'?t match|รหัสผ่านที่คุณป้อนไม่ถูกต้อง|รหัสผ่านไม่ถูกต้อง|password you entered is incorrect|find your account|couldn'?t find your account/i.test(
    t
  );
}

/** กล่องเขียนโพสต์ หรือรายการโพสต์ในฟีด มองเห็นอยู่ไหม — หลักฐานว่าเข้าฟีดแล้วจริง */
export async function looksLikeFeedPage(page: Page): Promise<boolean> {
  const composer = await page
    .getByText(/คิดอะไรอยู่|What'?s on your mind|What are you thinking|Write something/i)
    .first()
    .isVisible({ timeout: 1500 })
    .catch(() => false);
  if (composer) return true;
  return page
    .locator('[role="feed"] [role="article"], [role="feed"] article, main [role="article"]')
    .first()
    .isVisible({ timeout: 1500 })
    .catch(() => false);
}

export async function getAuthState(page: Page): Promise<AuthState> {
  const url = page.url();
  // ดูเฉพาะ path ไม่ดู query: ยืนยันตัวตนเสร็จ Facebook พากลับหน้า Home เป็น /?checkpoint_src=any
  // ถ้าดูทั้งลิงก์จะเข้าใจผิดว่ายังติด checkpoint แล้วรอจนหมดเวลา (เกิด 28 ต.ค. 2569)
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    /* ลิงก์แปลก ใช้ทั้งลิงก์ */
  }
  /** หน้า checkpoint / 2FA / ยืนยันตัวตน — ขยาย pattern กันพลาดแล้วไปถือว่า logged_in หรือ unknown แล้วปิด Chrome */
  if (
    /checkpoint|two_step|two-step|approvals_code|login\/device-based|device-based|recover\/|auth_platform|captcha|submit[_-]?identification|account[_-]?quality|login\/notif|cookie|session[_-]?audit|security\/|privacy\/checkpoint|help\/contact|confirm|verification/i.test(
      path
    )
  ) {
    return 'checkpoint';
  }
  if (/\/login\/?(\?|$)|login\.php/i.test(url)) return 'login_form';
  /**
   * เห็นกล่อง "คิดอะไรอยู่" หรือฟีดบนโดเมน facebook = เข้าฟีดแล้ว ตัดสินก่อนอ่านข้อความหน้า
   * เดิมอ่านแค่ 1,200 ตัวอักษรแรกของหน้า ซึ่งเป็นเมนูซ้าย + "ทางลัดของคุณ" (ชื่องานยาว) จนไม่ถึงกล่องโพสต์
   * บอทเลยนั่งรอ "ยืนยันตัวตน" 5 นาทีทั้งที่ฟีดขึ้นอยู่ตรงหน้า แล้วพักบัญชีผิด ๆ (Moody Keyanna 3 พ.ย. 2569)
   */
  if (/facebook\.com/i.test(url) && (await looksLikeFeedPage(page))) {
    return 'logged_in';
  }
  const snippet = await page
    .evaluate(() => (document.body?.innerText || '').slice(0, 1200))
    .catch(() => '');
  if (
    /ยืนยันตัวตน|ยืนยันว่าเป็น|ตรวจสอบความปลอดภัย|รหัสยืนยัน|ส่งรหัส|verify your identity|security check|two-factor|authentication code|Enter login code|Approve from another device|Check your notifications/i.test(
      snippet
    )
  ) {
    return 'checkpoint';
  }
  const loginVisible = await page
    .locator('input[data-testid="royal-email"], input[id="email"], input[name="email"]')
    .first()
    .isVisible({ timeout: 800 })
    .catch(() => false);
  const passVisible = await page
    .locator('input[data-testid="royal-pass"], input[id="pass"], input[name="pass"]')
    .first()
    .isVisible({ timeout: 600 })
    .catch(() => false);
  /** มีทั้งอีเมล+รหัส มักเป็นฟอร์มล็อกอินจริง ไม่ใช่แค่ช่องยืนยัน */
  if (loginVisible && passVisible) return 'login_form';
  if (loginVisible && /facebook\.com\/login/i.test(url)) return 'login_form';

  /**
   * อย่าถือว่า logged_in แค่เพราะโดเมน facebook.com — ช่วง checkpoint/รีเฟรช body อาจว่างหรือยังไม่มีฟีด
   * แล้ว Playwright จะบันทึก session ก่อนเวลาแล้วปิด Chrome
   */
  if (/facebook\.com/i.test(url)) {
    if (/Loading|กำลังโหลด|please wait|กรุณารอ/i.test(snippet)) {
      return 'unknown';
    }
    if (
      /What'?s on your mind|คิดอะไรอยู่|สร้างโพสต์|Create a post|What are you thinking|Write something/i.test(
        snippet
      )
    ) {
      return 'logged_in';
    }
    const looksLikeFeed = await page
      .locator('[role="feed"] [role="article"], [role="feed"] article, main [role="article"]')
      .first()
      .isVisible({ timeout: 2000 })
      .catch(() => false);
    if (looksLikeFeed) {
      return 'logged_in';
    }
    let onBareHome = false;
    try {
      const uo = new URL(url);
      const path = (uo.pathname || '/').replace(/\/+$/, '') || '/';
      onBareHome = /^(www\.|web\.|m\.)?facebook\.com$/i.test(uo.hostname) && path === '/';
    } catch {
      onBareHome = false;
    }
    if (onBareHome) {
      return 'unknown';
    }
    return 'logged_in';
  }
  if (/fbcdn\.net/i.test(url)) {
    return 'unknown';
  }
  return 'unknown';
}

async function waitForAuthState(page: Page, timeoutMs: number): Promise<AuthState> {
  /** เฉพาะหน้าโหลดภายใน (about:blank / data:) — อย่าตัดทุก URL ที่ไม่ใช่ facebook เดี๋ยว logic หลัง goto เพี้ยน */
  const u = page.url();
  if (u === 'about:blank' || u.startsWith('data:')) {
    return 'unknown';
  }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await getAuthState(page);
    if (state === 'checkpoint' || state === 'logged_in') return state;
    await page.waitForTimeout(2000);
  }
  return 'unknown';
}

async function waitUntilLoggedIn(page: Page, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await getAuthState(page);
    if (state === 'logged_in') return true;
    /** checkpoint / login_form / unknown ยังรอให้ผู้ใช้ทำขั้นตอนในเบราว์เซอร์ */
    await page.waitForTimeout(2500);
  }
  return false;
}
