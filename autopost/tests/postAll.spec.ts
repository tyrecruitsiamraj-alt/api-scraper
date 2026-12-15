/**
 * Dynamic Post Bot - โพสต์ตาม Assignments จาก Web Admin
 * อ่าน config จาก data/*.json + .env
 */
import { test } from './humanBrowser.fixture';
import { getPlaywrightTestTimeoutMs } from '../playwright-test-timeout';
import {
  loadDynamicConfig,
  facebookLogin,
  postToGroup,
  maxJoinsPerRun,
  resolveJobImage,
  runLog,
  getBetweenPostsDelaySec,
  getBatchBreakSec,
  buildDailyPostPlanForUser,
  pauseUserPosting,
  pauseUserForFacebookLimit,
  isAccountLimitedMessage,
  readFacebookRestrictionEnd,
  getFailStreakLimit,
  getPauseHours,
  handoffRemainingGroups,
} from '../src/helpers';
import type { PostDelaySettings, DailyPlanItem } from '../src/helpers';
import { rememberMembership, type MembershipState } from '../src/helpers/groupMembership';
import { actAsPersonal, switchToPage, type ActivePage } from '../src/helpers/pageIdentity';

/** ลิงก์สมัครแยกกลุ่มจาก Jarvis — นิยามเดียวกับฝั่งเว็บ (server/group-apply-link.js) */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { captionForGroup } = require('../server/group-apply-link') as {
  captionForGroup: (
    job: { caption?: string | null; apply_link?: string | null; group_links?: unknown },
    groupRowId: string
  ) => { caption: string; apply_link: string | null; replaced: boolean };
};

/** โพสต์รูปอย่างเดียวแล้วคอมเมนต์แคปชัน — ทดลองทีละบัญชี (server/caption-comment.js · 29 พ.ย. 2569) */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const captionCommentLib = require('../server/caption-comment') as {
  captionInCommentOn: (user: unknown) => boolean;
  ensureCaptionCommentColumns: (db: unknown) => Promise<boolean>;
};

const DEFAULT_SHEET_URL =
  process.env.DEFAULT_SHEET_URL ||
  'https://script.google.com/macros/s/AKfycbzqB97xnjUC7QZwTq2QnXUI372lxsO9acZTVxXJ3HF9G-T71h-HqccaNyMR6E612MYQ/exec';

function getJobIds(a: { job_ids?: string[]; job_id?: string }): string[] {
  if (Array.isArray(a.job_ids) && a.job_ids.length > 0) return a.job_ids;
  if (a.job_id) return [a.job_id];
  return [];
}

const LOADING_HTML_DB = `<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width"/><title>AUTO-POST</title><style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0}p{margin:12px 20px;text-align:center;max-width:28rem;line-height:1.5}</style></head><body><div><p><strong>AUTO-POST</strong></p><p id="m">กำลังโหลดข้อมูลจากฐานข้อมูล…</p></div></body></html>`;

const LOADING_HTML_READY = LOADING_HTML_DB.replace(
  'กำลังโหลดข้อมูลจากฐานข้อมูล…',
  'กำลังเตรียมโพสต์ตาม Assignments…'
);

/** ใช้ setContent แทน data: URL — บาง Chrome/Playwright นำทางจาก data: → https แล้วพฤติกรรมแปลก */
async function showWorkerLoadingPage(pg: import('@playwright/test').Page, html: string) {
  await pg.setContent(html, { waitUntil: 'domcontentloaded', timeout: 30_000 });
}

test('Dynamic Post: รันโพสต์ตาม Assignments', async ({ page, request }) => {
  test.setTimeout(getPlaywrightTestTimeoutMs());
  let activePage = page;

  /** ไม่ปล่อย about:blank ระหว่างรอ DB — ผู้ใช้เห็นว่าระบบทำงานอยู่ */
  await showWorkerLoadingPage(page, LOADING_HTML_DB);

  /** โหลด config ก่อน — ห้าม goto facebook.com ก่อน restore session (ทำใน facebookLogin) */
  console.log('⏳ กำลังโหลด Assignments จากฐานข้อมูล...');
  const CONFIG_LOAD_MS = Math.min(300_000, Math.max(30_000, Number(process.env.CONFIG_LOAD_TIMEOUT_MS) || 120_000));
  const config = await Promise.race([
    loadDynamicConfig(),
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`หมดเวลาโหลด config (${Math.round(CONFIG_LOAD_MS / 1000)}s) — เช็ก DATABASE_URL / เครือข่าย`)), CONFIG_LOAD_MS)
    ),
  ]);
  await showWorkerLoadingPage(page, LOADING_HTML_READY);
  /** กำลังโพสต์ในนามเพจไหน (null = ในนามบัญชีตัวเอง) — สลับเมื่อครบเพดานบัญชีตัวเอง */
  let actingPage: ActivePage | null = null;
  const ensureActivePageForUser = async (user: {
    id: string;
    name?: string;
    email?: string;
    password?: string;
    env_key?: string;
  }): Promise<boolean> => {
    if (!activePage.isClosed()) return true;
    if (!user.email || !user.password) return false;
    console.log(`♻️ [${user.name || user.id}] ตรวจพบหน้า browser ปิด — กำลัง login ใหม่อัตโนมัติ`);
    activePage = await facebookLogin(activePage, user.email, user.password, {
      userLabel: user.name || user.id,
      sessionKey: String(user.env_key || user.id || user.email || 'default'),
    });
    // ล็อกอินใหม่เริ่มในนามตัวเองเสมอ — ถ้ากำลังลงในนามเพจอยู่ สลับกลับเป็นเพจ
    if (actingPage) {
      try {
        actingPage = await switchToPage(activePage, actingPage.id, user.name || user.id);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.log(`❌ [${user.name || user.id}] ${msg}`);
        await runLog({ level: 'error', message: msg, user_id: user.id }).catch(() => {});
        return false;
      }
    }
    console.log(`✅ [${user.name || user.id}] กลับมาออนไลน์แล้ว ดำเนินงานต่อ`);
    return true;
  };

  if (config.users.length === 0) {
    throw new Error('ไม่มี User ในระบบ — ตรวจสอบฐานข้อมูล (DATABASE_URL) หรือ data/users.json');
  }
  const usersWithCreds = config.users.filter(
    (u) => String(u.email || '').trim() !== '' && String(u.password || '').trim() !== ''
  );
  if (usersWithCreds.length === 0) {
    throw new Error(
      'ไม่มี User ใดที่มี email+password สำหรับบอท — ใส่ในแก้ไข User (Admin) หรือตั้ง USER_{env_key}_EMAIL และ USER_{env_key}_PASSWORD ใน .env บนเครื่องที่รัน Playwright/worker'
    );
  }
  let assignments = config.assignments;
  const filterIds = process.env.ASSIGNMENT_IDS?.split(',').map((s) => s.trim()).filter(Boolean);
  if (filterIds && filterIds.length > 0) {
    const wanted = new Set(filterIds.map(String));
    assignments = assignments.filter((a) => wanted.has(String(a.id)));
    console.log(`📌 โพสต์เฉพาะ Assignments: ${filterIds.join(', ')}`);
  }
  if (assignments.length === 0) {
    const hint = filterIds?.length
      ? `ไม่พบ Assignment ตาม ASSIGNMENT_IDS=${filterIds.join(',')}`
      : 'ไม่มี Assignment ในระบบ — ตรวจสอบฐานข้อมูลหรือ data/assignments.json';
    throw new Error(hint);
  }

  const groupMap = new Map<string, { fb_group_id: string; sheet_url?: string }>();
  for (const g of config.groups) {
    groupMap.set(g.id, { fb_group_id: g.fb_group_id, sheet_url: g.sheet_url });
  }

  /**
   * เช็คเร็วก่อน login: assignment ที่จะโพสต์ resolve "กลุ่มปลายทาง" ได้อย่างน้อย 1 ไหม
   * (กลุ่มจาก assignment เอง ถ้าว่างใช้กลุ่มของ user). ถ้าไม่มีเลย = หยุดทันที
   * ไม่ต้องเปิด Chrome/login ค้างรอ + ให้ข้อความบอกวิธีแก้ชัด (แทนที่จะไปตายท้ายลูปด้วย error ยาว ๆ)
   */
  const resolveGroupIds = (a: { user_id?: string; group_ids?: unknown }): string[] => {
    const owner = config.users.find((u) => u.id === String(a.user_id || ''));
    const raw = (Array.isArray(a.group_ids) && a.group_ids.length > 0
      ? a.group_ids
      : ((owner as { group_ids?: unknown })?.group_ids ?? [])) as unknown[];
    return (Array.isArray(raw) ? raw : []).map(String).filter((gid) => groupMap.has(gid));
  };
  if (!assignments.some((a) => resolveGroupIds(a).length > 0)) {
    throw new Error(
      'ยังไม่ได้เลือกกลุ่มโพสต์ให้บัญชีนี้ — ไปที่ ตั้งค่า › กลุ่มโพสต์ แล้วติ๊กกลุ่มให้บัญชี จากนั้นลองโพสต์ใหม่'
    );
  }

  /** จัดกลุ่ม assignment ตามบัญชี (คงลำดับสร้าง) — คิวจาก server เป็น 1 งาน/บัญชีอยู่แล้ว แต่รองรับหลายบัญชีใน run เดียวด้วย */
  const assignmentsByUser = new Map<string, typeof assignments>();
  for (const a of assignments) {
    const key = String(a.user_id || '');
    if (!key) continue;
    if (!assignmentsByUser.has(key)) assignmentsByUser.set(key, [] as typeof assignments);
    assignmentsByUser.get(key)!.push(a);
  }

  let currentUserId: string | null = null;
  /** นับโพสต์ต่อ user — ใช้พักตาม batch_size ใน post_settings */
  let postsSinceBreak = 0;
  let activePostSettings: PostDelaySettings | undefined;
  /** มีอย่างน้อย 1 บัญชีที่ config ครบ (creds + กลุ่ม/งาน) — กันจบเทสต์แบบ exit 0 ทั้งที่ตั้งค่าผิด */
  let anyUserConfigReady = false;
  /** มีอย่างน้อย 1 บัญชีที่ได้แผนโพสต์วันนี้ (ไม่ติดโควต้า/พัก) */
  let anyUserPlanned = false;
  let totalPosted = 0;

  for (const [userId, userAssignments] of assignmentsByUser.entries()) {
    const user = config.users.find((u) => u.id === userId);
    // งานนี้เปิดโปรไฟล์ Chrome ของบัญชีเดียว (FB_PROFILE_ID) — บัญชีอื่นห้ามล็อกอินซ้อนในโปรไฟล์นี้
    if (user && process.env.FB_PROFILE_ID && String(process.env.FB_PROFILE_ID) !== String(user.id)) {
      console.log(`⏭️ ข้าม ${user.name || user.id}: งานนี้เปิดโปรไฟล์ Chrome ของบัญชี ${process.env.FB_PROFILE_ID}`);
      continue;
    }
    if (!user) {
      console.log(`⏭️ ข้าม user ${userId}: ไม่พบในตาราง users`);
      continue;
    }
    if (!user.email || !user.password) {
      console.log(`⏭️ ข้าม user ${user.id}: ไม่มี credentials ใน .env (USER_${user.env_key || user.id}_EMAIL)`);
      continue;
    }
    const userLabel = user.name || user.id;

    /**
     * บัญชีนี้โพสต์ต่อไม่ได้/ถึงข้อจำกัดแล้ว — ส่งงาน+กลุ่มที่ยังไม่ได้ลงให้บัญชีอื่นที่ว่างโพสต์แทน
     * บัญชีที่รับไปจะกรอง cooldown + โควต้าของตัวเองอีกชั้นตอนวางแผน จึงไม่โพสต์ซ้ำกลุ่มที่เพิ่งลง
     * บันทึกรอบบอกเสมอว่าส่งให้ใครกี่กลุ่ม หรือไม่มีใครว่างรับต่อ (ไม่สลับเงียบ)
     */
    const handoffGroups = async (jobIds: string[], groupIds: string[], why: string) => {
      const jobs = [...new Set(jobIds.filter(Boolean))];
      const groups = [...new Set(groupIds.filter(Boolean))];
      if (!jobs.length || !groups.length) return;
      try {
        const moved = await handoffRemainingGroups(user.id, jobs, groups, `handoff:${user.id}`);
        if (moved) {
          const extra = moved.skipped > 0 ? ` (อีก ${moved.skipped} กลุ่มเกินโควต้าวันนี้ของบัญชีใหม่ รอรอบหน้า)` : '';
          const msg = `${why} — ส่ง ${moved.groups} กลุ่มให้บัญชี ${moved.account.label} โพสต์แทน${extra}`;
          console.log(`🔄 [${userLabel}] ${msg}`);
          await runLog({ level: 'info', message: msg, user_id: user.id, meta: { kind: 'handoff', to: moved.account.id } });
        } else {
          const msg = `${why} — เหลือ ${groups.length} กลุ่มที่ยังไม่ได้ลง แต่ไม่มีบัญชีอื่นที่ว่างรับต่อ`;
          console.log(`⚠️ [${userLabel}] ${msg}`);
          await runLog({ level: 'warn', message: msg, user_id: user.id, meta: { kind: 'handoff', to: null } });
        }
      } catch (e) {
        await runLog({ level: 'warn', message: `${why} — ส่งต่อบัญชีอื่นไม่สำเร็จ: ${(e as Error).message}`, user_id: user.id });
      }
    };

    /** แผนวันนี้ของบัญชีนี้: cap/วัน + วอร์มบัญชีใหม่ + cooldown คู่ซ้ำ + เรียงกลุ่มที่เคยได้เบอร์ก่อน */
    const assignmentIds = userAssignments.map((a) => String(a.id));
    let planItems: DailyPlanItem[] = [];
    // ตั้งแต่ 8 พ.ย. 2569 worker ไม่ส่ง IGNORE_DAILY_CAP ให้งานไหนแล้ว (ทุกงานนับเพดาน) — เหลือไว้ใช้รันมือเท่านั้น
    const ignoreCap = String(process.env.IGNORE_DAILY_CAP || '') === '1';
    const plan = await buildDailyPostPlanForUser(user.id, assignmentIds, { ignoreCap });
    if (plan) {
      if (plan.reason === 'no_candidates') {
        console.log(`⏭️ ข้าม ${userLabel}: ไม่พบกลุ่ม/งานที่ใช้โพสต์ (เช็กหน้า Assignment หรือ Users)`);
        continue;
      }
      anyUserConfigReady = true;
      if (plan.items.length === 0) {
        const detail =
          plan.reason === 'paused'
            ? `บัญชีถูกพักชั่วคราวถึง ${plan.paused_until || '-'} (${plan.pause_reason || 'circuit breaker'})`
            : plan.reason === 'daily_cap_reached'
              ? `ครบโควต้าวันนี้แล้ว (${plan.posted_today}/${plan.cap} โพสต์)`
              : 'คู่ที่เหลือติด cooldown หรือถูกบัญชีอื่นจองไปแล้ววันนี้';
        console.log(`⏸️ [${userLabel}] ไม่โพสต์วันนี้ — ${detail}`);
        // run_stop = เหตุที่รอบนี้ไม่ได้โพสต์ เป็นรหัส (server/post-stop.js) — ตอนจบรอบเซิร์ฟเวอร์คัดลอกไปไว้ที่รอบ
        const stopCode = plan.reason === 'paused' ? 'account' : plan.reason === 'daily_cap_reached' ? 'daily_cap' : 'group_wait';
        await runLog({ level: 'info', message: `ข้ามการโพสต์: ${detail}`, user_id: user.id, meta: { kind: 'run_stop', code: stopCode } });
        // บัญชีนี้ถึงข้อจำกัดแล้ว (เต็มโควต้า/ถูกพัก) — ส่งงานให้บัญชีอื่นโพสต์แทนทันที ไม่ต้องรอพรุ่งนี้
        // บัญชีที่รับไปจะกรอง cooldown/โควต้าของตัวเองอีกชั้นตอนวางแผน จึงไม่โพสต์ซ้ำกลุ่มที่เพิ่งลง
        if (plan.reason === 'daily_cap_reached' || plan.reason === 'paused') {
          await handoffGroups(plan.all_groups?.jobs ?? [], plan.all_groups?.groups ?? [], detail);
        }
        continue;
      }
      anyUserPlanned = true;
      // แผนถูกตัดเพราะโควต้าวันนี้เหลือไม่พอ — ส่วนที่เกินส่งให้บัญชีอื่นโพสต์แทนเลย
      if (plan.cap_skipped?.length) {
        await handoffGroups(
          [...new Set(plan.cap_skipped.map((c) => String(c.job_id)))],
          [...new Set(plan.cap_skipped.map((c) => String(c.group_row_id)))],
          `เกินโควต้าวันนี้ของบัญชีนี้ (${plan.cap}/วัน)`,
        );
      }
      if (plan.over_cap_override) {
        console.log(
          `⚠️ [${userLabel}] เกินโควต้าวันนี้แล้ว (${plan.posted_today}/${plan.cap}) — โพสต์ต่อเพราะสั่งเอง (override) เสี่ยงโดน Facebook จำกัดเพิ่ม`
        );
      }
      console.log(
        `🗓️ [${userLabel}] แผนวันนี้ ${plan.items.length} โพสต์ (โควต้า ${plan.cap}/วัน โพสต์แล้ว ${plan.posted_today}, ` +
          `เคยได้ผล ${plan.items.filter((i) => i.tier === 'proven').length} · ลองใหม่ ${plan.items.filter((i) => i.tier === 'explore').length} · ` +
          `ติด cooldown ${plan.cooldown_skipped ?? 0} · บัญชีอื่นจองแล้ว ${plan.reserved_by_others ?? 0})`
      );
    } else {
      /** โหมดไม่มี DATABASE_URL (data/*.json) — พฤติกรรมเดิม: โพสต์ทุกกลุ่มของทุก assignment */
      for (const assignment of userAssignments) {
        const jobIds = getJobIds(assignment);
        const selectedGroupIds = Array.isArray(assignment.group_ids) ? assignment.group_ids : [];
        const sourceGroupIds = selectedGroupIds.length > 0 ? selectedGroupIds : (user.group_ids || []);
        for (const jid of jobIds) {
          for (const gid of sourceGroupIds) {
            const g = groupMap.get(gid);
            if (!g) continue;
            planItems.push({
              assignment_id: String(assignment.id),
              job_id: String(jid),
              group_row_id: String(gid),
              fb_group_id: g.fb_group_id,
              group_name: null,
              sheet_url: g.sheet_url || null,
              tier: 'explore',
              score: 0,
            });
          }
        }
      }
      if (planItems.length === 0) {
        console.log(`⏭️ ข้าม ${userLabel}: ไม่พบกลุ่ม/งานที่ใช้โพสต์`);
        continue;
      }
      anyUserConfigReady = true;
      anyUserPlanned = true;
    }
    if (plan) planItems = plan.items;
    /** อายุบัญชีจากแผน — บัญชีใหม่ (<14 วัน) เว้นระหว่างโพสต์นานกว่า · ไม่มีแผน (โหมด json) หรือติ๊กใช้งานมานาน = ช่วงปกติ */
    const accountAgeDays = plan && !plan.skip_warmup ? (plan.age_days ?? null) : undefined;

    if (currentUserId !== user.id) {
      activePage = await facebookLogin(activePage, user.email, user.password, {
        userLabel,
        sessionKey: String(user.env_key || user.id || user.email || 'default'),
      });
      actingPage = null;
      console.log('▶️ Login สำเร็จ เริ่มโพสต์อัตโนมัติ (ไม่ต้องกด Resume)');
      currentUserId = user.id;
      postsSinceBreak = 0;
      activePostSettings = user.post_settings;
    }

    /**
     * บัญชีที่มีเพจ (เจ้าของ 15 ธ.ค. 2569): ลงในนามตัวเองก่อนจนครบเพดานบัญชี แล้วสลับเป็นเพจลงต่อ
     * personalLeft = ยังลงในนามตัวเองได้อีกกี่กลุ่มวันนี้ · ไม่มีเพจ = ไม่จำกัดตรงนี้ (เพดานรวมคุมที่แผนแล้ว)
     */
    const pageIdForRun = plan?.as_page_id ?? null;
    let personalLeft =
      pageIdForRun && plan?.cap_personal != null ? Math.max(0, plan.cap_personal - (plan.posted_today_personal ?? 0)) : Infinity;
    if (actingPage && personalLeft > 0) {
      await actAsPersonal(activePage, userLabel);
      actingPage = null;
    }

    // แผนของรอบนี้ตามลำดับที่จะโพสต์ — หน้าเว็บใช้บอกว่าสั่งกี่กลุ่มและกำลังโพสต์กลุ่มที่เท่าไร
    await runLog({
      level: 'info',
      message: `แผนโพสต์ ${planItems.length} กลุ่ม`,
      user_id: user.id,
      meta: {
        kind: 'plan',
        items: planItems.map((i) => ({ assignment_id: i.assignment_id, job_id: i.job_id, group_id: i.fb_group_id })),
      },
    });

    /** โควต้ากดเข้าร่วมกลุ่มที่ยังไม่ได้เป็นสมาชิก ต่อบัญชีต่อรอบ (AUTO_JOIN_MAX_PER_RUN, 0 = ปิด) */
    const joinBudget = { used: 0, max: maxJoinsPerRun() };

    /** บัญชีทดลองแคปชันในคอมเมนต์: ต้องเขียนฐานตรงได้ (เก็บแคปชันที่รอคอมเมนต์) ไม่งั้นโพสต์แบบเดิม */
    let captionToComment = false;
    /**
     * เครื่องนี้คอมเมนต์ภายหลังได้ไหม — ใช้กับบัญชีที่เปิดสวิตช์ และใบสั่ง "ข้อความสั้น + คอมเมนต์" จาก Jarvis (8 ธ.ค. 2569)
     * ใบสั่งแบบนั้นไม่ต้องเปิดสวิตช์บัญชี (คนสั่งเลือกแบบโพสต์เองใน Jarvis)
     */
    let commentReady = false;
    // ใบสั่งที่ต้องคอมเมนต์แคปชัน: "ข้อความสั้น + คอมเมนต์" (post_text) · "รูป + คอมเมนต์" (caption_to_comment · 8 ธ.ค. 2569)
    const hasShortOrder = planItems.some((i) => {
      const j = config.jobs.find((x) => x.id === i.job_id);
      return Boolean(j?.post_text?.trim()) || j?.caption_to_comment === true;
    });
    const accountFlag = captionCommentLib.captionInCommentOn(user);
    if (accountFlag || hasShortOrder) {
      try {
        if (!process.env.DATABASE_URL) throw new Error('เครื่องนี้ไม่ได้ต่อฐานข้อมูลตรง');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        await captionCommentLib.ensureCaptionCommentColumns(require('../server/db'));
        commentReady = true;
        captionToComment = accountFlag;
        if (accountFlag) {
          await runLog({ level: 'info', message: 'บัญชีนี้ทดลองโพสต์รูปอย่างเดียว แล้วคอมเมนต์แคปชันใต้โพสต์', user_id: user.id, meta: { kind: 'caption_in_comment' } });
        }
      } catch (e) {
        await runLog({
          level: 'warn',
          message: `${accountFlag ? 'เปิดทดลองแคปชันในคอมเมนต์ไว้' : 'มีใบสั่งที่ต้องคอมเมนต์แคปชัน'} แต่รอบนี้โพสต์แคปชันเต็มแบบเดิม: ${String((e as Error).message).slice(0, 160)}`,
          user_id: user.id,
        });
      }
    }

    /** circuit breaker: fail ติดกันหลายกลุ่ม = สัญญาณบัญชีโดนจำกัด — หยุดก่อนจะเผาบัญชี */
    let failStreak = 0;
    let lastJobId: string | null = null;
    /** ตำแหน่งที่กำลังโพสต์ — ใช้นับกลุ่มที่ยังไม่ได้ลงเมื่อบัญชีนี้ไปต่อไม่ได้ */
    let currentIndex = 0;

    /**
     * บัญชีนี้โพสต์ต่อไม่ได้แล้ว — กลุ่มที่ยังไม่ได้ลง "ไม่" ส่งให้บัญชีอื่น (เจ้าของเคาะ 9 พ.ย. 2569)
     * เหตุ: ส่งต่อทันทีแล้วบัญชีที่รับโดนตามเป็นทอด ๆ (Burkhart Debe รับ 26 กลุ่ม โดนที่กลุ่มที่ 9)
     * ระบบไม่โพสต์กลุ่มที่เหลือเองภายหลัง (เครื่อง Windows ปิดรอบโพสต์ 8:00) — ใบจาก Jarvis จะสรุปผลแล้วคนสั่งเลือกบัญชีใหม่
     */
    const deferRest = async (why: string) => {
      const rest = planItems.length - (currentIndex + 1);
      if (rest <= 0) return;
      const msg = `${why} — ยังเหลือ ${rest} กลุ่มที่ไม่ได้ลง ไม่ส่งให้บัญชีอื่น (กันโดนจำกัดตามกัน) ถ้าต้องการให้สั่งใหม่ด้วยบัญชีอื่น`;
      console.log(`⏸️ [${userLabel}] ${msg}`);
      await runLog({ level: 'warn', message: msg, user_id: user.id, meta: { kind: 'run_stop', code: 'account', groups: rest } });
    };
    for (const [planIndex, item] of planItems.entries()) {
      currentIndex = planIndex;
      const job = config.jobs.find((j) => j.id === item.job_id);
      if (!job) {
        console.log(`⏭️ ข้าม job ${item.job_id}: ไม่พบใน config`);
        continue;
      }
      if (item.job_id !== lastJobId) {
        await runLog({
          level: 'info',
          message: `เริ่มโพสต์งาน "${job.title}"`,
          assignment_id: item.assignment_id,
          user_id: user.id,
          job_id: item.job_id,
        });
        lastJobId = item.job_id;
      }

      /** เฟส 3: แนบรูปจาก image_ref (AI) ถ้ามี — resolve เป็นไฟล์ในเครื่อง worker */
      const imagePath = job.image_ref ? await resolveJobImage(job.image_ref) : null;
      if (job.image_ref && !imagePath) {
        console.log(`⚠️ [${userLabel}] ดึงรูป job "${job.title}" ไม่ได้ (${job.image_ref}) — โพสต์ข้อความล้วน`);
      }

      /** ลิงก์สมัครแยกกลุ่ม: ใบสั่งจาก Jarvis ที่มี group_links → กลุ่มนี้ได้ลิงก์ของตัวเอง (ส่วนอื่นเหมือนเดิม) */
      const perGroup = captionForGroup(job, item.group_row_id);
      if (perGroup.replaced) {
        console.log(`🔗 [${userLabel}] กลุ่ม ${item.fb_group_id} ใช้ลิงก์สมัครของกลุ่ม ${perGroup.apply_link}`);
      }
      const postItem = {
        title: job.title,
        owner: job.owner,
        company: job.company,
        caption: perGroup.caption,
        apply_link: perGroup.apply_link || undefined,
        comment_reply: job.comment_reply,
        groupID: [item.fb_group_id],
        image_ref: job.image_ref,
        imagePath: imagePath || undefined,
        post_text: job.post_text?.trim() || undefined,
        post_bg: job.post_bg ? Number(job.post_bg) : undefined,
      };
      const gID = item.fb_group_id;
      // ครบเพดานบัญชีตัวเองแล้ว → สลับเป็นเพจ · สลับไม่ติด = หยุดส่วนที่เหลือ ไม่ลงในนามตัวเองเกินเพดาน
      if (pageIdForRun && personalLeft <= 0 && !actingPage && !activePage.isClosed()) {
        try {
          actingPage = await switchToPage(activePage, pageIdForRun, userLabel);
          await runLog({
            level: 'info',
            message: `ครบเพดานบัญชีตัวเองแล้ว — ลงต่อในนามเพจ ${actingPage.name}`,
            user_id: user.id,
            meta: { kind: 'as_page', page_id: actingPage.id },
          });
        } catch (e) {
          const msg = `${e instanceof Error ? e.message : String(e)} — ยังเหลือ ${planItems.length - planIndex} กลุ่มที่ไม่ได้ลง`;
          console.log(`❌ [${userLabel}] ${msg}`);
          await runLog({ level: 'error', message: msg, user_id: user.id, meta: { kind: 'run_stop', code: 'account' } });
          break;
        }
      }
      await runLog({
        level: 'info',
        message: `กำลังโพสต์ลงกลุ่ม ${gID}`,
        assignment_id: item.assignment_id,
        user_id: user.id,
        job_id: item.job_id,
        group_id: gID,
        meta: { kind: 'group_start' },
      });

      let posted = false;
      let captionResult: { mode: 'image_only' | 'short_text'; commented: boolean; note: string | null } | undefined;
      let membership: { state: string; message: string | null; visitor?: boolean } | undefined;
      let postError: string | undefined;
      let skipReason: string | undefined;
      let skipDetail: string | undefined;
      const maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const pageReady = await ensureActivePageForUser(user);
        if (!pageReady) break;
        console.log(
          `🚀 [${userLabel}] โพสต์งาน "${job.title}" ไปกลุ่ม ${gID} (ครั้งที่ ${attempt}/${maxAttempts})`
        );
        const postOpts: Parameters<typeof postToGroup>[4] = {
          userLabel,
          // ลงในนามเพจ: บอทหาโพสต์ที่เพิ่งลงจากชื่อผู้โพสต์ = ชื่อเพจ
          posterName: actingPage?.name || user.poster_name || user.name || 'Poster',
          sheetUrl: item.sheet_url || DEFAULT_SHEET_URL || user.sheet_url || '',
          blacklistGroups: user.blacklist_groups,
          assignmentId: item.assignment_id,
          userId: user.id,
          jobId: item.job_id,
          groupId: gID,
          joinBudget,
          // ใบสั่ง "รูป + คอมเมนต์" = แคปชันไปคอมเมนต์ทุกบัญชี (ต้องคอมเมนต์ภายหลังได้ก่อน)
          // ลงในนามเพจไม่คอมเมนต์แคปชันภายหลัง — ตัวเก็บคอมเมนต์ทำงานในนามบัญชีตัวเอง คอมเมนต์จะไม่ใช่ของเพจ
          captionToComment: !actingPage && (captionToComment || (commentReady && job.caption_to_comment === true)),
          commentReady,
          postAsPageName: actingPage?.name,
          postAsPageId: actingPage?.id,
        };
        posted = await postToGroup(activePage, request, postItem, gID, postOpts);
        captionResult = postOpts.captionComment ?? captionResult;
        membership = postOpts.membership ?? membership;
        postError = postOpts.postError;
        skipReason = postOpts.skipReason;
        skipDetail = postOpts.skipDetail;
        if (membership?.state === 'joined') {
          await runLog({
            level: 'info',
            message: `เข้าร่วมกลุ่ม ${gID} ให้แล้ว`,
            assignment_id: item.assignment_id,
            user_id: user.id,
            job_id: item.job_id,
            group_id: gID,
            meta: { kind: 'join', state: 'joined' },
          });
        }
        if (posted) break;
        // Facebook ตอบกลับมาแล้วว่าไม่รับ — โพสต์ซ้ำทันทีมีแต่จะโดนหนักขึ้น
        if (postError) break;
        // ทำตามใบสั่งไม่ได้ (เช่น ใส่พื้นหลังสีไม่ได้) — ลองซ้ำก็เจอหน้าเดิม
        if (skipReason) break;
        // ยังไม่ได้เป็นสมาชิก (รออนุมัติ/ต้องตอบคำถาม/ครบโควต้า) — ลองซ้ำไม่ช่วย
        if (membership && membership.state !== 'member' && membership.state !== 'joined') break;
        if (!activePage.isClosed()) break;
        if (attempt < maxAttempts) {
          console.log(`⚠️ [${userLabel}] browser ปิดระหว่างโพสต์กลุ่ม ${gID} — เตรียม retry อัตโนมัติ`);
        }
      }
      // หน้าเว็บนับว่าบัญชีนี้เข้าร่วมกลุ่มไหนแล้ว (19 พ.ย. 2569) — โพสต์ได้ = เป็นสมาชิก · ยังไม่เป็น = จดเหตุ
      // สมาชิกภาพที่จำไว้เป็นของบัญชีตัวเอง — ตอนลงในนามเพจไม่จด (เพจกับบัญชีเป็นสมาชิกคนละกลุ่ม)
      if (!actingPage) {
        if (posted) await rememberMembership(user.id, gID, membership?.visitor ? 'visitor' : 'member');
        else if (membership && membership.state !== 'member') await rememberMembership(user.id, gID, membership.state as MembershipState, membership.message);
      }
      if (posted && !actingPage) personalLeft -= 1;
      if (posted) {
        totalPosted += 1;
        failStreak = 0;
        await runLog({
          level: 'success',
          message: `โพสต์สำเร็จ: ${job.title} → กลุ่ม ${gID}${
            captionResult
              ? ` · ${captionResult.mode === 'short_text' ? 'ข้อความสั้น' : 'รูปอย่างเดียว'} ${captionResult.commented ? 'คอมเมนต์แคปชันแล้ว' : captionResult.note ?? 'แคปชันรอคอมเมนต์'}`
              : ''
          }`,
          assignment_id: item.assignment_id,
          user_id: user.id,
          job_id: item.job_id,
          group_id: gID,
          ...(captionResult ? { meta: { kind: 'caption_in_comment', commented: captionResult.commented, note: captionResult.note } } : {}),
        });
      } else if (skipReason) {
        // ไม่ได้กดโพสต์เพราะทำตามใบสั่งไม่ได้ ไม่ใช่ Facebook ไม่รับ — ไม่นับ circuit breaker ไม่พักบัญชี (11 ธ.ค. 2569)
        await runLog({
          level: 'warn',
          message: `${skipReason} (${job.title} → กลุ่ม ${gID})`,
          meta: { kind: 'post_bg_failed', detail: skipDetail ?? null },
          assignment_id: item.assignment_id,
          user_id: user.id,
          job_id: item.job_id,
          group_id: gID,
        });
        await activePage.waitForTimeout((30 + Math.floor(Math.random() * 31)) * 1000);
        continue;
      } else {
        // ข้ามเพราะยังไม่ได้เป็นสมาชิก ไม่ใช่สัญญาณบัญชีโดนจำกัด — ไม่นับ circuit breaker
        const membershipSkip = Boolean(membership && membership.state !== 'member' && membership.state !== 'joined');
        if (!membershipSkip) failStreak += 1;
        await runLog({
          level: 'warn',
          message: membershipSkip
            ? `${membership!.message} (กลุ่ม ${gID})`
            : postError
              ? `Facebook ไม่รับโพสต์: ${job.title} → กลุ่ม ${gID} — ${postError}`
              : `โพสต์ไม่สำเร็จ: ${job.title} → กลุ่ม ${gID} (ถ้ามีจะบันทึก screenshot/HTML ไว้ที่โฟลเดอร์ artifacts/)`,
          ...(membershipSkip
            ? { meta: { kind: 'join', state: membership!.state } }
            : postError
              ? { meta: { kind: 'post_rejected', facebook_message: postError } }
              : {}),
          assignment_id: item.assignment_id,
          user_id: user.id,
          job_id: item.job_id,
          group_id: gID,
        });
        const streakLimit = getFailStreakLimit();
        // Facebook บอกตรง ๆ ว่าจำกัดบัญชี = หยุดทันที ไม่ลองกลุ่มที่เหลือให้บัญชีแย่ลง
        const accountLimited = !membershipSkip && isAccountLimitedMessage(postError);
        if (failStreak >= streakLimit || accountLimited) {
          const pauseHours = getPauseHours();
          if (accountLimited) {
            // หาวันปลดล็อกจากหน้าสถานะบัญชีก่อน (ป๊อปอัปไม่บอกวัน) · ข้อความที่เห็นบันทึกไว้ทุกครั้ง
            const restriction = await readFacebookRestrictionEnd(activePage);
            await runLog({
              level: 'info',
              message: restriction.until
                ? `อ่านวันปลดล็อกจากหน้า Facebook ได้: ${new Date(restriction.until).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}`
                : 'อ่านวันปลดล็อกจากหน้า Facebook ไม่ได้ — พักตามจำนวนครั้งที่โดน',
              meta: { kind: 'fb_restriction_page', until: restriction.until, pages: restriction.pages },
              user_id: user.id,
            });
            // โดนซ้ำพักนานขึ้น: เซิร์ฟเวอร์นับครั้งจากบันทึกรอบ (ต้องพักก่อนเขียนบันทึกครั้งนี้ ไม่งั้นนับซ้ำ)
            try {
              const paused = await pauseUserForFacebookLimit(user.id, pauseHours, restriction.until);
              console.log(`🛑 [${userLabel}] ${paused.reason}`);
              await runLog({ level: 'error', message: paused.reason, user_id: user.id });
            } catch (e) {
              // พักไม่สำเร็จต้องเห็นในบันทึกรอบ ไม่เงียบ — บัญชีจะยังถูกสั่งโพสต์ต่อได้
              const reason = `Facebook จำกัดการโพสต์ของบัญชีนี้ — พักบัญชีอัตโนมัติไม่สำเร็จ: ${(e as Error).message}`;
              console.log(`🛑 [${userLabel}] ${reason}`);
              await runLog({ level: 'error', message: reason, user_id: user.id });
            }
            await deferRest('บัญชีถูก Facebook จำกัด');
            break;
          }
          const reason = `โพสต์ไม่สำเร็จติดกัน ${failStreak} กลุ่ม — circuit breaker พัก ${pauseHours} ชม. (อาจโดน Facebook จำกัดการโพสต์)`;
          console.log(`🛑 [${userLabel}] ${reason}`);
          await runLog({ level: 'error', message: reason, user_id: user.id });
          try {
            await pauseUserPosting(user.id, pauseHours, reason);
          } catch (e) {
            // พักไม่สำเร็จต้องเห็นในบันทึกรอบ ไม่เงียบ — บัญชีจะยังถูกสั่งโพสต์ต่อได้
            await runLog({ level: 'error', message: `พักบัญชีอัตโนมัติไม่สำเร็จ: ${(e as Error).message}`, user_id: user.id });
          }
          await deferRest('บัญชีถูกพักจาก circuit breaker');
          break;
        }
        // ไม่ได้โพสต์อะไรลงกลุ่มนี้ — ไม่ต้องรอเต็มช่วง แต่ไม่ข้ามรัว ๆ (หน่วง 30–60 วิ)
        if (membershipSkip) {
          await activePage.waitForTimeout((30 + Math.floor(Math.random() * 31)) * 1000);
          continue;
        }
      }
      postsSinceBreak += 1;
      // กลุ่มสุดท้ายของแผนแล้ว ไม่ต้องรอ (บัญชีใหม่เว้น 30 นาที รอเปล่า ๆ จนงานโดนตัดว่าเกินเวลา)
      if (planIndex === planItems.length - 1) continue;
      const batchSize =
        Number(activePostSettings?.batch_size) ||
        Number(process.env.HUMAN_BATCH_SIZE) ||
        5;
      if (batchSize > 0 && postsSinceBreak >= batchSize) {
        const breakSec = getBatchBreakSec(activePostSettings, accountAgeDays);
        console.log(
          `☕ [${userLabel}] พักหลังโพสต์ ${postsSinceBreak} กลุ่ม (~${breakSec}s) ตาม batch_size`
        );
        await activePage.waitForTimeout(breakSec * 1000);
        postsSinceBreak = 0;
      } else {
        const delaySec = getBetweenPostsDelaySec(activePostSettings, accountAgeDays);
        console.log(`⏳ [${userLabel}] รอ ~${delaySec}s ก่อนกลุ่มถัดไป`);
        await activePage.waitForTimeout(delaySec * 1000);
      }
    }
  }

  if (!anyUserConfigReady) {
    throw new Error(
      'ไม่มี Assignment ที่โพสต์ได้ — ทุกรายการถูกข้าม ตรวจสอบ: ① User ของ assignment ตรงกับตาราง users ② job_ids / job_id ③ กลุ่ม (เลือกใน Assignment หรือกลุ่มใน User) ต้องมี fb_group_id ④ บนเครื่อง worker ต้องมี USER_{env_key}_EMAIL และ USER_{env_key}_PASSWORD'
    );
  }
  if (!anyUserPlanned) {
    console.log('✅ ทุกบัญชีครบโควต้าวันนี้/ถูกพักชั่วคราว — ไม่มีอะไรต้องโพสต์เพิ่ม');
    return;
  }

  console.log(`✅ โพสต์ครบตามแผนแล้ว (${totalPosted} โพสต์)`);
});
