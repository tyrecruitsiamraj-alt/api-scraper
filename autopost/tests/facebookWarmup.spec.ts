import type { Page } from '@playwright/test';
import { test } from './humanBrowser.fixture';
import { facebookLogin, loadDynamicConfig, runLog, humanPause, humanClick, isAccountLimitedMessage } from '../src/helpers';
import { randomInt } from '../src/helpers/humanBehavior';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { warmupSessionPlan } = require('../server/post-pacing') as {
  warmupSessionPlan: () => { feed_sec: number; groups: number; group_sec: number; likes: number; job_shares: number; feed_shares: number };
};
// แชร์โพสต์งานของเรา: เลือกจากฐานตรง (worker มี DATABASE_URL) — ใบ Jarvis ยังรับคนเท่านั้น (server/post-boost.js)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const boostDb = process.env.DATABASE_URL ? require('../server/db') : null;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const postBoost = require('../server/post-boost') as {
  pickShareTarget: (db: unknown, userId: string) => Promise<{ id: string; post_link: string; job_title: string | null } | null>;
  recordShare: (db: unknown, userId: string, postLogId: string) => Promise<void>;
};

/**
 * เลี้ยงบัญชี (เจ้าของเคาะ 9 พ.ย. 2569 · ทุกบัญชี + แชร์ 14 ธ.ค. 2569) — เลื่อนฟีด เข้าดูกลุ่ม กดถูกใจ แชร์ · ไม่โพสต์ ไม่คอมเมนต์
 * เหตุ: บัญชีชุด 28 ต.ค. ไม่เคยทำอะไรนอกจากโพสต์ แล้วโดนจำกัด 29 จาก 34 บัญชีในสัปดาห์แรก
 * บันทึกรอบใช้ level 'info' เท่านั้น — 'success' ถูกนับเป็นวันโพสต์แรก (อายุบัญชี)
 */

/**
 * ปุ่มถูกใจของโพสต์ หาจากชื่อปุ่ม (aria-label หรือคำบนปุ่ม) ตรงคำเท่านั้น — ไม่โดน "เลิกถูกใจ" / "ถูกใจ: 12 คน"
 * เดิมหาแค่ div ที่มี aria-label ตรง ๆ: 8 รอบ 8 บัญชีวันที่ 10 พ.ย. 2569 ไม่เจอปุ่มเลยสักรอบ (กดถูกใจ 0 ทุกรอบ)
 */
const LIKE_NAME = /^(ถูกใจ|Like)$/;

/** เลื่อนหน้าแบบคนอ่าน: เลื่อนลงทีละช่วง หยุดอ่าน บางทีเลื่อนขึ้นนิดหน่อย */
async function scrollFor(page: Page, seconds: number, onPause?: () => Promise<void>) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    await page.mouse.wheel(0, randomInt(250, 700)).catch(() => {});
    await humanPause(page, 1500, 6000);
    if (Math.random() < 0.15) {
      await page.mouse.wheel(0, -randomInt(100, 300)).catch(() => {});
      await humanPause(page, 800, 2000);
    }
    if (Math.random() < 0.1) await humanPause(page, 6000, 15000);
    if (onPause) await onPause();
  }
}

type LikeTally = { tries: number; seen: number };

/** กดถูกใจโพสต์ที่อยู่บนจอ 1 โพสต์ · คืน 'liked' | 'none' | 'limited' (Facebook ขึ้นว่าจำกัด) · นับว่าเจอปุ่มกี่ครั้งไว้บอกในบันทึก */
async function likeOneVisible(page: Page, tally: LikeTally): Promise<'liked' | 'none' | 'limited'> {
  tally.tries += 1;
  const viewport = page.viewportSize();
  const buttons = await page.getByRole('button', { name: LIKE_NAME }).all().catch(() => []);
  tally.seen += buttons.length;
  for (const btn of buttons) {
    if ((await btn.getAttribute('aria-pressed').catch(() => null)) === 'true') continue;
    const box = await btn.boundingBox().catch(() => null);
    if (!box || !viewport || box.y < 80 || box.y + box.height > viewport.height - 40) continue;
    await humanClick(page, btn);
    await humanPause(page, 1500, 3000);
    const dialog = await page.locator('[role="dialog"], [role="alertdialog"]').allInnerTexts().catch(() => [] as string[]);
    if (dialog.some((t) => isAccountLimitedMessage(t))) {
      await page.keyboard.press('Escape').catch(() => {});
      return 'limited';
    }
    return 'liked';
  }
  return 'none';
}

/**
 * ปุ่มแชร์ของโพสต์: คำบนปุ่ม "แชร์" หรือ aria-label "ส่งสิ่งนี้ให้เพื่อนหรือโพสต์ไว้บนโปรไฟล์ของคุณ"
 * ตัวเลือกในหน้าต่างแชร์: "แชร์ตอนนี้" (ไปหน้าโปรไฟล์ของบัญชี)
 */
const SHARE_NAME = /^(แชร์|Share)$|^ส่งสิ่งนี้ให้เพื่อน|^Send this to friends/i;
const SHARE_NOW_NAME = /^(แชร์ตอนนี้|แชร์เลย|Share now)/i;
/**
 * โพสต์ในฟีดที่ไม่แชร์: การเมือง พนัน เงินกู้ ขายของ/โฆษณา ข่าวร้าย 18+ — อ่านข้อความโพสต์ไม่ได้ = ไม่แชร์
 */
const FEED_SHARE_BLOCK =
  /การเมือง|พรรค|เลือกตั้ง|นายก|รัฐบาล|ส\.ส\.|ประท้วง|ม็อบ|ศาสนา|หวย|พนัน|บาคาร่า|สล็อต|คาสิโน|เครดิตฟรี|ฝากถอน|กู้เงิน|เงินด่วน|สินเชื่อ|18\+|xxx|ขาย|ราคา|โปร|สั่งซื้อ|ลดราคา|Sponsored|ได้รับการสนับสนุน|ผู้สนับสนุน|เสียชีวิต|ศพ|ฆ่า|ยิง|ข่มขืน|อุบัติเหตุ|ด่วน!|แชร์ต่อ|ข่าวปลอม/i;

/** กดแชร์โพสต์ (ปุ่มที่ให้มา) → แชร์ตอนนี้ · คืน 'shared' | 'none' | 'limited' พร้อมเหตุ */
async function shareWithButton(page: Page, btn: import('@playwright/test').Locator): Promise<{ r: 'shared' | 'none' | 'limited'; note: string }> {
  await humanClick(page, btn);
  await humanPause(page, 1500, 3000);
  const option = page.getByRole('button', { name: SHARE_NOW_NAME }).or(page.getByRole('menuitem', { name: SHARE_NOW_NAME })).first();
  const found = await option.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
  if (!found) {
    await page.keyboard.press('Escape').catch(() => {});
    return { r: 'none', note: 'ไม่เจอปุ่ม "แชร์ตอนนี้"' };
  }
  await humanClick(page, option);
  await humanPause(page, 2500, 4500);
  const dialog = await page.locator('[role="dialog"], [role="alertdialog"]').allInnerTexts().catch(() => [] as string[]);
  if (dialog.some((t) => isAccountLimitedMessage(t))) {
    await page.keyboard.press('Escape').catch(() => {});
    return { r: 'limited', note: 'Facebook ขึ้นว่าจำกัดการใช้งาน' };
  }
  return { r: 'shared', note: '' };
}

/** แชร์โพสต์ในฟีดที่อยู่บนจอ 1 โพสต์ ที่ข้อความไม่เข้าข่ายห้าม */
async function shareOneVisibleFeed(page: Page): Promise<{ r: 'shared' | 'none' | 'limited'; note: string }> {
  const viewport = page.viewportSize();
  const buttons = await page.getByRole('button', { name: SHARE_NAME }).all().catch(() => []);
  for (const btn of buttons) {
    const box = await btn.boundingBox().catch(() => null);
    if (!box || !viewport || box.y < 80 || box.y + box.height > viewport.height - 40) continue;
    const text = await btn
      .evaluate((el) => (el.closest('[role="article"], [aria-posinset], [data-pagelet^="FeedUnit"]') as HTMLElement | null)?.innerText || '')
      .catch(() => '');
    if (text.trim().length < 30 || FEED_SHARE_BLOCK.test(text)) continue;
    return shareWithButton(page, btn);
  }
  return { r: 'none', note: 'ไม่มีโพสต์ที่แชร์ได้บนจอ' };
}

test('อุ่นเครื่องบัญชีใหม่: เลื่อนฟีด เข้าดูกลุ่ม กดถูกใจ (ไม่โพสต์)', async ({ page }) => {
  const userId = String(process.env.WARMUP_USER_ID || '').trim();
  if (!userId) throw new Error('งานอุ่นเครื่องไม่มี WARMUP_USER_ID');

  const config = await loadDynamicConfig();
  const user = config.users.find((item) => String(item.id) === userId);
  if (!user) throw new Error(`ไม่พบบัญชี Facebook ${userId}`);
  if (!user.email || !user.password) throw new Error('บัญชี Facebook ยังไม่มี Email/Password บนเครื่องที่ผูกไว้');

  // กลุ่มที่บัญชีนี้เกี่ยวข้อง: กลุ่มประจำ หรือกลุ่มจากงานโพสต์ของบัญชี (แบบเดียวกับ facebookPreflight)
  const homeIds = new Set((Array.isArray(user.group_ids) ? user.group_ids : []).map(String));
  const orderIds = new Set(
    config.assignments
      .filter((a) => String(a.user_id) === userId)
      .flatMap((a) => (Array.isArray(a.group_ids) ? a.group_ids.map(String) : [])),
  );
  const pool = config.groups.filter((g) => g.fb_group_id && (homeIds.has(String(g.id)) || orderIds.has(String(g.id))));

  const plan = warmupSessionPlan();
  const groups = [...pool].sort(() => Math.random() - 0.5).slice(0, plan.groups);
  test.setTimeout((plan.feed_sec + groups.length * (plan.group_sec + 60) + 5 * 60) * 1000);

  const label = user.name || user.id;
  const activePage = await facebookLogin(page, user.email, user.password, {
    userLabel: label,
    sessionKey: String(user.env_key || user.id || user.email || 'default'),
    checkpointWaitMinutes: 2,
  });
  await activePage.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 90_000 });
  let path = activePage.url();
  try {
    path = new URL(activePage.url()).pathname;
  } catch {
    /* ใช้ทั้งลิงก์ */
  }
  if (/login|checkpoint|noLogIn|recover|verification/i.test(path)) {
    throw new Error(`บัญชียังเข้า Facebook ไม่ได้ (${activePage.url()}) — ยังไม่ผ่านการยืนยันตัวตน`);
  }
  await humanPause(activePage, 2000, 4000);

  // กดถูกใจตามแผน เป็นช่วง ๆ ไม่รัว · ฟีดยังไม่ครบก็ไปกดในกลุ่มต่อ
  let liked = 0;
  let limited = false;
  const tally: LikeTally = { tries: 0, seen: 0 };
  const maybeLike = async () => {
    if (limited || liked >= plan.likes || Math.random() > 0.2) return;
    const r = await likeOneVisible(activePage, tally);
    if (r === 'liked') liked += 1;
    if (r === 'limited') limited = true;
  };
  const firstFeed = Math.round(plan.feed_sec * 0.6);
  await scrollFor(activePage, firstFeed, maybeLike);

  let visited = 0;
  for (const g of groups) {
    try {
      await activePage.goto(`https://www.facebook.com/groups/${g.fb_group_id}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await humanPause(activePage, 2000, 4000);
      await scrollFor(activePage, plan.group_sec, maybeLike);
      visited += 1;
    } catch (e) {
      console.warn(`[warmup] เปิดกลุ่ม ${g.fb_group_id} ไม่ได้: ${(e as Error).message}`);
    }
  }

  // แชร์โพสต์งานของเรา (ใบ Jarvis ยังรับคน · บัญชีนี้ยังไม่เคยแชร์โพสต์นั้น)
  let jobShared = 0;
  let jobShareNote = '';
  if (!limited && plan.job_shares > 0) {
    const target = boostDb ? await postBoost.pickShareTarget(boostDb, String(user.id)).catch(() => null) : null;
    if (!target) {
      jobShareNote = boostDb ? 'ไม่มีโพสต์งานที่ใบยังรับคนให้แชร์' : 'เครื่องนี้ต่อฐานไม่ได้';
    } else {
      try {
        await activePage.goto(target.post_link, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await humanPause(activePage, 3000, 6000);
        const btn = activePage.getByRole('button', { name: SHARE_NAME }).first();
        if (await btn.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
          const r = await shareWithButton(activePage, btn);
          if (r.r === 'shared') {
            jobShared = 1;
            await postBoost.recordShare(boostDb, String(user.id), target.id).catch(() => {});
          }
          if (r.r === 'limited') limited = true;
          jobShareNote = r.note;
        } else {
          jobShareNote = 'ไม่เจอปุ่มแชร์บนโพสต์งาน';
        }
      } catch (e) {
        jobShareNote = `เปิดโพสต์งานไม่ได้: ${(e as Error).message.slice(0, 80)}`;
      }
    }
  }

  // เล่นฟีดต่อ แชร์โพสต์ที่น่าสนใจบ้าง
  let feedShared = 0;
  let feedShareNote = '';
  await activePage.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => {});
  await scrollFor(activePage, plan.feed_sec - firstFeed, async () => {
    if (limited || feedShared >= plan.feed_shares || Math.random() > 0.25) return;
    const r = await shareOneVisibleFeed(activePage);
    if (r.r === 'shared') feedShared += 1;
    if (r.r === 'limited') limited = true;
    feedShareNote = r.note;
  });

  const minutes = Math.round((plan.feed_sec + visited * plan.group_sec) / 60);
  const likeNote =
    liked >= plan.likes || limited ? '' : tally.seen === 0 ? ` (มองหา ${tally.tries} ครั้ง ไม่เจอปุ่มถูกใจบนจอ)` : ` (เจอปุ่ม ${tally.seen} ครั้ง แต่ไม่อยู่ในจอ)`;
  const jobNote = plan.job_shares && !jobShared && jobShareNote ? ` (${jobShareNote})` : '';
  const feedNote = plan.feed_shares && !feedShared && feedShareNote ? ` (${feedShareNote})` : '';
  const msg = `เลี้ยงบัญชี: เลื่อนฟีดและดูกลุ่มราว ${minutes} นาที · เข้าดู ${visited} กลุ่ม · กดถูกใจ ${liked}/${plan.likes} โพสต์${likeNote} · แชร์โพสต์งาน ${jobShared}/${plan.job_shares}${jobNote} · แชร์จากฟีด ${feedShared}/${plan.feed_shares}${feedNote} (ไม่โพสต์)`;
  console.log(`🔥 [${label}] ${msg}`);
  await runLog({
    level: 'info',
    message: msg,
    user_id: user.id,
    meta: {
      kind: 'warmup', groups: visited, likes: liked, likes_planned: plan.likes, like_tries: tally.tries, like_buttons_seen: tally.seen,
      job_shares: jobShared, job_shares_planned: plan.job_shares, job_share_note: jobShareNote || null,
      feed_shares: feedShared, feed_shares_planned: plan.feed_shares, feed_share_note: feedShareNote || null,
    },
  });
  if (limited) {
    const warn = 'เลี้ยงบัญชี: Facebook ขึ้นว่าจำกัดการใช้งานตอนกดถูกใจ/แชร์ — หยุดกด';
    console.log(`⚠️ [${label}] ${warn}`);
    await runLog({ level: 'warn', message: warn, user_id: user.id, meta: { kind: 'warmup_limited' } });
  }
});
