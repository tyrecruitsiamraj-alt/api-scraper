import { resolveProvider } from './connectors/registry.js';
import { dailyRemaining, nextQuotaReset } from './core/scrape-task-result.js';
import { RateLimiter } from './core/anti-ban.js';
import { splitCriteria, siteFiltersGender } from './core/candidate-match.js';
import { classifyScrapeOutcome, lessonRowsToLogHits, rememberedPreventionLog } from './core/scrape-failure-learning.js';
import { evaluateResumeQualification, summarizeRejections } from './core/resume-qualification.js';
import {
  applyCompletenessGaps,
  isResumeAttachmentsComplete,
  isResumeBodyComplete,
  isResumeDeliveryComplete,
  hasFullName,
  taskEntryGaps,
  withStoredIdentity,
  resumeAttachmentGaps,
  resumeBodyGaps,
  resumeContactGaps,
} from './core/resume-completeness.js';
import { envInt, sleep } from './config.js';
import {
  countScrapedToday,
  finishRun,
  storedIdentityByExternalId,
  getConnectorCooldownUntil,
  isTaskEnabled,
  saveAsset,
  saveConnectorAccountStatus,
  saveConnectorSession,
  linkCandidateToTask,
  markCandidateNameHidden,
  recordResumeSearchAttempt,
  listScrapeFailureLessons,
  recordScrapeFailureLesson,
  setConnectorCooldown,
  startRun,
  touchRun,
  taskExternalIds,
  upsertCandidate,
  connectorRevealedRecently,
  upsertSource,
  withTransaction,
} from './db/repositories.js';

const COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2h after a soft-ban
// เว็บไม่เปิดเบอร์ผู้สมัครกี่คนติดกัน (โดยยังไม่เคยได้เบอร์ในรอบนี้) ถึงหยุดรอบ — ไม่เปิดโปรไฟล์ต่อให้เปลืองโควต้า
const CONTACT_HIDDEN_STOP = envInt('CONTACT_HIDDEN_STOP', 3);
// บัญชีเพิ่งเปิดเบอร์ได้ในรอบก่อน ๆ = บัญชียังใช้ได้ คนที่ไม่เปิดเบอร์เป็นรายคน → ข้ามไปเปิดคนถัดไป ไม่ล้มทั้งใบ
// (24 พ.ย. 2569: OPL6909099/073/092 ล้มเพราะ 3 คนแรกไม่เปิดเบอร์ ทั้งที่ชั่วโมงเดียวกันบัญชีนี้ได้เบอร์คนอื่น)
const CONTACT_HIDDEN_STOP_ALIVE = envInt('CONTACT_HIDDEN_STOP_ALIVE', 10);
const CANDIDATE_TIMEOUT_MS = envInt('CANDIDATE_TIMEOUT_MS', 180_000); // skip hung resume fetches
const LOGIN_TIMEOUT_MS = envInt('LOGIN_TIMEOUT_MS', 300_000); // browser login must finish within 5 min
// Provider search can hang while its browser/page is technically alive. A DB
// heartbeat alone must not keep such a run "running" forever. Bound each search
// round and close Chromium on timeout so the queue can retry or finish as an
// infrastructure error instead of showing fake activity.
const SEARCH_TIMEOUT_MS = envInt('SEARCH_TIMEOUT_MS', 180_000);

function timeoutMessage(label, ms) {
  if (label === 'login') {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    return `เข้าสู่ระบบไม่สำเร็จภายใน ${minutes} นาที กรุณาตรวจสอบ CAPTCHA, บัญชีที่เปิดค้างในเครื่องอื่น หรือการเชื่อมต่อของ Worker [timeout:login:${ms}ms]`;
  }
  return `timeout:${label}:${ms}ms`;
}

export function withTimeout(promise, ms, label, { onTimeout } = {}) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Promise.race only rejects the caller; it does not cancel the work that
        // is still running. Give session providers a chance to close Chromium.
        try {
          onTimeout?.();
        } catch {
          // Cleanup is best-effort and must not hide the original timeout.
        }
        const error = new Error(timeoutMessage(label, ms));
        error.code = label === 'login' ? 'LOGIN_TIMEOUT' : 'OPERATION_TIMEOUT';
        reject(error);
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function isSessionError(e) {
  if (e?.needsRelogin || e?.code === 'LOGIN_TIMEOUT') return true;
  const m = String(e?.message ?? '');
  return /session_expired|session_redirect|Max redirect|jobpost|not_authenticated|logged-out|timeout:login/i.test(m);
}

/**
 * ลองค้นทีละคำก่อนเปิดโปรไฟล์ — ดูแค่จำนวนในรายการผลค้น ไม่เปิดเรซูเม่ ไม่กินโควต้า (เจ้าของ 16 ธ.ค. 2569)
 * ใช้ตัวกรองบนเว็บชุดเดียวกับรอบค้นจริง (siteCriteria) · คืน Map(term → { count, capped, accepted })
 * count = null เมื่อลองค้นไม่สำเร็จ (ไม่ใช่หลักฐานว่าไม่มีคน) · บัญชีพักอยู่ = ไม่ล็อกอิน คืน Map ว่าง
 */
export async function probeSearchTerms(connector, criteria, terms, runtime, { cap = 30, onHeartbeat } = {}) {
  const out = new Map();
  if (!terms.length) return out;
  const provider = resolveProvider(connector.platform);
  if (await getConnectorCooldownUntil(connector.id)) return out;
  const { siteCriteria } = splitCriteria(criteria, { siteGender: siteFiltersGender(connector.platform) });
  let browser = null;
  let context = null;
  try {
    const loginController = new AbortController();
    const sess = await withTimeout(
      provider.getSession({
        headless: provider.headful ? false : runtime.headless,
        debug: runtime.debug,
        username: connector.username,
        password: connector.password(),
        storageState: connector.session_state ?? undefined,
        forceLogin: !connector.session_state && Boolean(connector.username),
        onHeartbeat,
        signal: loginController.signal,
      }),
      LOGIN_TIMEOUT_MS,
      'login',
      { onTimeout: () => loginController.abort() },
    );
    browser = sess.browser;
    context = sess.context;
    await saveConnectorSession(connector.id, await sess.dumpState());
    for (const term of terms) {
      await onHeartbeat?.();
      try {
        const probeCriteria = { ...siteCriteria, position: term, maxCandidates: cap };
        delete probeCriteria.keyword;
        const r = await withTimeout(
          provider.searchResumeIds(sess, probeCriteria, { ...runtime, probe: true }),
          SEARCH_TIMEOUT_MS,
          'search',
        );
        const count = Array.isArray(r?.ids) ? r.ids.length : 0;
        out.set(term, { count, capped: count >= cap, accepted: true });
      } catch (e) {
        // เว็บไม่รับคำนี้เป็นตำแหน่ง (JobBKK ไม่มีชิป) = ค้นคำนี้ไม่ได้จริง นับเป็น 0
        if (/JOBBKK_FILTER_NOT_APPLIED: Normal Search ไม่ยืนยันตำแหน่ง/.test(String(e?.message))) {
          out.set(term, { count: 0, capped: false, accepted: false });
        } else {
          out.set(term, { count: null, capped: false, accepted: false });
          console.warn(`  [${connector.label}] ลองค้น "${term}" ไม่สำเร็จ: ${String(e?.message).split('\n')[0].slice(0, 160)}`);
          if (isSessionError(e) || e?.fatal) break; // เว็บไม่ให้ค้น/โดนแบน: ลองคำต่อไปก็ได้ผลเดิม ไม่ยิงซ้ำ
        }
      }
      console.log(`  [${connector.label}] ลองค้น "${term}" → ${out.get(term).count ?? '?'}${out.get(term).capped ? '+' : ''} คน`);
      await sleep(1500 + Math.floor(Math.random() * 2000));
    }
  } catch (e) {
    console.warn(`  [${connector.label}] ลองค้นคำค้นไม่สำเร็จ (${String(e?.message).slice(0, 160)}) — ค้นตามลำดับเดิม`);
  } finally {
    if (provider.logout && context) await provider.logout(context, { debug: runtime.debug }).catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  return out;
}

/**
 * Run one scrape for a connector and persist everything to Postgres.
 * Honors per-round limit, daily cap, rate limiting, and soft-ban cooldown.
 */
export async function runConnector(connector, criteria, runtime, opts = {}) {
  const runStartedAt = Date.now();
  const provider = resolveProvider(connector.platform);
  const limiter = new RateLimiter({ minMs: runtime.delayMin, maxMs: runtime.delayMax });
  const runId = await startRun(connector.id, connector.platform, criteria, opts.taskId ?? null);
  const remembered = await listScrapeFailureLessons().catch(() => []);
  console.log(rememberedPreventionLog(lessonRowsToLogHits(remembered)));
  // A provider can spend minutes in login or loading a browser page.  Persist a
  // small, independent heartbeat so recovery can distinguish a live slow run
  // from an abandoned process.  It also keeps the task's UI timestamp fresh.
  const beat = async () => {
    await touchRun(runId);
    await opts.onHeartbeat?.();
  };
  await beat();
  const heartbeatTimer = setInterval(() => {
    void beat().catch((e) => console.warn(`  [${connector.label}] run heartbeat failed: ${e.message}`));
  }, 15_000);
  heartbeatTimer.unref?.();

  let newCount = 0;
  let updatedCount = 0;
  let failed = 0;
  let found = 0;
  // ตัวกรองที่เว็บรับ/ไม่รับในรอบค้น (JobBKK Normal Search) — เก็บลง resume_search_attempts.search_metadata ให้ไล่ย้อนได้
  let searchFilters = null;
  let filteredOut = 0; // ไม่ตรงเงื่อนไข local (อายุ/วุฒิ/จังหวัด/เพศ) — ข้ามโดยไม่นับเข้า target
  let opened = 0;
  let qualified = 0;
  let needsReview = 0;
  let rejected = 0;
  let duplicate = 0;
  const reasonCounts = {};
  let status = 'success';
  let cooldownUntil = null; // ISO — บัญชีถูกพักถึงเมื่อไร (ให้คิวรอจนพ้นแทนการลองใหม่ทันที)
  let waitReason = null; // 'daily_cap' = โควต้าวันนี้เต็ม รอคิววันถัดไป (ไม่ใช่งานล้ม)
  // เว็บไม่ยอมเปิดเบอร์/อีเมลผู้สมัคร (provider ตั้ง record.contact_hidden) — โดนติดกันโดยยังไม่เคยได้เบอร์เลย = หยุดรอบ
  let contactHidden = 0;
  // เรซูเม่ที่เปิดแล้วไม่บันทึก (ไม่มีชื่อ นามสกุล หรือช่องทางติดต่อ) — จดเลขไว้ในรอบ ไม่ให้รอบถัดไปของใบนี้เปิดซ้ำ
  const skippedExternalIds = new Set();
  let contactShown = 0;
  let stopHiddenContacts = false;
  let error = null;
  let browser = null;
  let activeContext = null; // tracked so the finally can log out to free the session

  // "ค้นกว้าง กรองแม่น": ส่งแค่ตำแหน่ง/คำค้นไปเว็บ (กัน AND ซ้อนแล้วเหลือ 0)
  // แล้วกรอง อายุ/วุฒิ/จังหวัด/เพศ จากเรซูเม่ที่ parse ได้ในระบบเราแทน
  const { siteCriteria, localFilters, active: localFilterActive } = splitCriteria(criteria, { siteGender: siteFiltersGender(connector.platform) });
  if (localFilterActive) {
    console.log(`  [${connector.label}] กรองในระบบ: ${Object.entries(localFilters).map(([k, v]) => `${k}=${v}`).join(' ')} (เว็บค้นด้วยตำแหน่ง/คำค้นอย่างเดียว)`);
  }

  // per-round limit ∩ เพดานต่อวันของบัญชีนี้ (แต่ละบัญชีมีแพ็กเกจของตัวเอง)
  const today = await countScrapedToday(connector.id);
  const daily = dailyRemaining({ connectorCap: connector.daily_cap, connectorToday: today });
  // Honor an explicitly requested count (count-mode tasks set criteria.maxCandidates);
  // fall back to the connector's per-round scrape_limit when none is given.
  // The daily caps below still bound the result strictly (anti-ban).
  const requested = criteria.maxCandidates ?? connector.scrape_limit;
  const target = Math.min(requested, daily.remaining);
  if (opts.onTarget) await opts.onTarget(target);

  try {
    if (opts.taskId && !(await isTaskEnabled(opts.taskId))) {
      status = 'stopped';
      error = 'หยุดแล้ว คนกดปิดงานนี้';
      return finalize();
    }
    // บัญชีที่เว็บเพิ่งจำกัด ห้ามล็อกอินซ้ำจนพ้นเวลาพัก — ล็อกอินระหว่างพักเสี่ยงโดนแบนถาวร
    const pausedUntil = await getConnectorCooldownUntil(connector.id);
    if (pausedUntil) {
      status = 'cooldown';
      cooldownUntil = pausedUntil.toISOString();
      error = `บัญชี ${connector.label} ถูกพักอยู่ เว็บเพิ่งจำกัดการใช้งาน`;
      console.warn(`  [${connector.label}] ${error} — ไม่ล็อกอินจนถึง ${cooldownUntil}`);
      return finalize();
    }
    if (target <= 0) {
      status = 'cooldown';
      error = `connector daily cap reached for ${connector.label} (${daily.used}/${daily.cap})`;
      // โควต้าเต็ม = ไม่ค้น งานนี้จบและตีกลับใบใน Jarvis ทันที (tasks-worker) ไม่ลองซ้ำ
      cooldownUntil = nextQuotaReset().toISOString();
      waitReason = 'daily_cap';
      console.warn(`  [${connector.label}] ${error} — รอคิวถึง ${cooldownUntil}`);
      return finalize();
    }

    const openSession = async (forceLogin = false) => {
      if (opts.onPhase) await opts.onPhase('login');
      if (opts.onHeartbeat) await opts.onHeartbeat();
      console.log(`  [${connector.label}] opening browser session${forceLogin ? ' (fresh login)' : ''}...`);
      const loginController = new AbortController();
      return withTimeout(
        provider.getSession({
          // Some providers (JobBKK) only work in a visible browser — headless login is
          // bot-blocked and detail pages render masked. Force headful for those.
          headless: provider.headful ? false : runtime.headless,
          debug: runtime.debug,
          username: connector.username,
          password: connector.password(),
          storageState: connector.session_state ?? undefined,
          forceLogin,
          onHeartbeat: opts.onHeartbeat,
          signal: loginController.signal,
        }),
        LOGIN_TIMEOUT_MS,
        'login',
        { onTimeout: () => loginController.abort() },
      );
    };

    // ไม่มีการล็อกอินที่จำไว้ (เพิ่งเปลี่ยนบัญชี) = ล็อกอินใหม่ด้วยชื่อผู้ใช้/รหัสของบัญชีนี้ ไม่หยิบไฟล์ล็อกอินเก่าในเครื่อง
    let sess = await openSession(!connector.session_state && Boolean(connector.username));
    browser = sess.browser;
    activeContext = sess.context;
    await saveConnectorSession(connector.id, await sess.dumpState());

    // ยอดเครดิตดูเบอร์/วันหมดสมาชิก (JobThai) — จดไว้ให้หน้าบัญชีโชว์ · เครดิตถึงยอดกันไว้ = ไม่เริ่มค้น
    const saveAccount = (st) => saveConnectorAccountStatus(connector.id, st).catch(() => {});
    if (provider.accountStatus) {
      const account = await provider.accountStatus(sess, runtime).catch((e) => {
        console.warn(`  [${connector.label}] อ่านสถานะบัญชีไม่ได้: ${e.message}`);
        return null;
      });
      if (account) {
        await saveAccount(account);
        const stop = provider.accountStopReason?.(account);
        if (stop) {
          status = 'failed';
          error = stop;
          console.warn(`  [${connector.label}] ${stop}`);
          return finalize();
        }
      }
    }

    // ขอผลค้นให้เลยคนที่ task นี้เคยเก็บแล้ว เพื่อให้ retry วิ่งต่อไปหาคนใหม่
    // โดยไม่เปิด Resume เดิมซ้ำและไม่กิน daily cap โดยเปล่าประโยชน์.
    const hiddenStopAt = (await connectorRevealedRecently(connector.id).catch(() => false))
      ? CONTACT_HIDDEN_STOP_ALIVE
      : CONTACT_HIDDEN_STOP;
    const priorExternalIds = new Set(
      opts.taskId ? await taskExternalIds(opts.taskId, connector.platform).catch(() => []) : [],
    );
    const baseIdTarget = target + priorExternalIds.size;
    const idTarget = localFilterActive ? Math.min(baseIdTarget * 3, baseIdTarget + 300) : baseIdTarget;
    const runSearch = () => withTimeout(
      provider.searchResumeIds(sess, { ...siteCriteria, maxCandidates: idTarget }, runtime),
      SEARCH_TIMEOUT_MS,
      'search',
      { onTimeout: () => void browser?.close().catch(() => {}) },
    );
    let search;
    try {
      search = await runSearch();
    } catch (e) {
      // Stale/hijacked session (login page, "logged in elsewhere" dialog, or a
      // non-results page): force a fresh browser login that takes over the
      // session, then retry the search ONCE so the run actually succeeds.
      if (!e.needsRelogin) throw e;
      console.warn(`  [${connector.label}] ${e.message} → forcing fresh login + retry`);
      await browser.close().catch(() => {});
      sess = await openSession(true);
      browser = sess.browser;
      activeContext = sess.context;
      await saveConnectorSession(connector.id, await sess.dumpState());
      search = await runSearch();
    }
    found = search.ids.length;
    if (search.strategies) {
      searchFilters = search.strategies;
      const normal = search.strategies.normal || {};
      console.log(`  [${connector.label}] ตัวกรองที่ติด: ${(normal.applied || []).join(', ') || '-'} · ไม่ติด: ${(normal.skipped || []).join(', ') || '-'}`);
    }
    // Provider ต้องผ่าน newest-first gate ก่อนคืน ids (official sort หรือหลักฐานวันที่บน card).
    // เก็บอันดับที่ผ่านการยืนยันไว้ก่อนตัดรายการซ้ำ เพื่อไม่เรียงกลับด้านตามเวลาเขียน DB.
    const sourceRankById = new Map(search.ids.map((id, index) => [String(id), index + 1]));
    // A retry may need to page past many Resume IDs already linked to this
    // task. Do not then open hundreds of profiles in one round: remove known
    // IDs before the detail loop and cap fresh profiles to a bounded sample.
    // This keeps a strict filter from looking stuck while still allowing the
    // adjacent-position loop to continue searching when the sample is too
    // small.
    const freshLimit = Math.max(target * 3, target);
    const freshIds = search.ids
      .filter((id) => !priorExternalIds.has(String(id)))
      .slice(0, freshLimit);
    if (freshIds.length < search.ids.length) {
      console.log(`  [${connector.label}] ตรวจรอบนี้ ${freshIds.length} รายการใหม่ (ตัดรายการเดิม/เกินขอบเขตออก ${search.ids.length - freshIds.length})`);
    }
    search = { ...search, ids: freshIds };

    // Login + search done — now scraping candidates. Flip the phase to 'scraping'
    // and re-assert the target (setTaskPhase resets progress_target to 0) so the
    // status bar narrates "ดึงข้อมูล N/target" instead of staying on "กำลัง login".
    if (opts.onPhase) await opts.onPhase('scraping');
    if (opts.onTarget) await opts.onTarget(target);

    const resumeFrom = Math.max(0, opts.resumeFrom ?? 0);
    if (resumeFrom > 0) {
      console.log(`  [${connector.label}] resuming from #${resumeFrom + 1} (skip ${resumeFrom} ids already scraped)`);
    }

    let saved = resumeFrom;
    if (saved > 0 && opts.onProgress) await opts.onProgress(saved, target);
    let sessionRelogins = 0;
    const MAX_SESSION_RELOGINS = 8;

    async function refreshSession(reason) {
      if (sessionRelogins >= MAX_SESSION_RELOGINS) throw new Error(`session_relogin_exhausted: ${reason}`);
      sessionRelogins += 1;
      console.warn(`  [${connector.label}] ${reason} → fresh login (${sessionRelogins}/${MAX_SESSION_RELOGINS})`);
      await browser.close().catch(() => {});
      if (opts.onPhase) await opts.onPhase('login');
      if (opts.onHeartbeat) await opts.onHeartbeat();
      sess = await openSession(true);
      browser = sess.browser;
      activeContext = sess.context;
      await saveConnectorSession(connector.id, await sess.dumpState());
      if (opts.onPhase) await opts.onPhase('scraping');
      if (opts.onTarget) await opts.onTarget(target);
      if (opts.onProgress) await opts.onProgress(saved, target); // restore counter after phase reset
    }

    for (let i = resumeFrom; i < search.ids.length; i += 1) {
      const id = search.ids[i];
      // Keep opening candidates until the qualified, unique target is reached or
      // this search result set is exhausted. Rejected/needs-review resumes must
      // not consume the requested delivery count.
      if (saved >= target) break;
      if (stopHiddenContacts) {
        status = 'failed';
        error = `CONTACT_REVEAL_BLOCKED: ${connector.label} ไม่เปิดเบอร์ผู้สมัคร ${contactHidden} คนติดกัน หยุดก่อนเปิดโปรไฟล์เพิ่ม`;
        console.error(`  ⛔ ${error}`);
        break;
      }
      // คนกดปิดงานระหว่างรัน — หยุดก่อนเปิดเรซูเม่ถัดไป (ไม่เปลืองโควต้า/เครดิตดูเบอร์)
      if (opts.taskId && !(await isTaskEnabled(opts.taskId).catch(() => true))) {
        status = 'stopped';
        error = 'หยุดแล้ว คนกดปิดงานนี้';
        console.log(`  [${connector.label}] ${error}`);
        break;
      }
      if (priorExternalIds.has(String(id))) {
        duplicate += 1;
        reasonCounts.duplicate = (reasonCounts.duplicate || 0) + 1;
        continue;
      }
      await limiter.wait();
      if (opts.onHeartbeat) await opts.onHeartbeat();
      try {
        await withTimeout((async () => {
        const url = provider.resumeDetailUrl(id);
        // Pass the whole session — providers pick what they need: JobBKK renders
        // the detail page in the browser context (data is client-side JS), while
        // JobThai reads it over HTTP via the request context.
        let html = await provider.fetchResumeHtml(sess, id, runtime);
        let parsed = provider.parseResumeHtml(html, { sourceUrl: url, index: saved + 1, focusPosition: criteria.position || '-' });
        const authBlocked = provider.isResumeAuthBlocked?.(html, url) ?? false;
        if (authBlocked) {
          await refreshSession(`resume ${id}: session expired (login page)`);
          html = await provider.fetchResumeHtml(sess, id, runtime);
          parsed = provider.parseResumeHtml(html, { sourceUrl: url, index: saved + 1, focusPosition: criteria.position || '-' });
        }
        if (provider.isResumeMasked?.(html)) {
          console.warn(`  [${id}] contact masked — still require education/work body`);
        }
        if (provider.finalizeCandidateRecord) {
          parsed = provider.finalizeCandidateRecord(parsed);
        }
        // Fail-closed body completeness: refetch until name/gender/age/place/edu/work are filled.
        const MAX_BODY_REFETCH = 2;
        for (let attempt = 0; attempt < MAX_BODY_REFETCH && !isResumeBodyComplete(parsed); attempt += 1) {
          const gaps = resumeBodyGaps(parsed);
          console.warn(`  ↻ resume ${id}: incomplete body (${gaps.join(',')}) — refetch ${attempt + 1}/${MAX_BODY_REFETCH}`);
          await sleep(900 + attempt * 400);
          html = await provider.fetchResumeHtml(sess, id, runtime);
          parsed = provider.parseResumeHtml(html, { sourceUrl: url, index: saved + 1, focusPosition: criteria.position || '-' });
          if (provider.finalizeCandidateRecord) parsed = provider.finalizeCandidateRecord(parsed);
        }
        // Also keep the legacy thin-shell refetch once if still thin.
        if (provider.isResumeProfileThin?.(parsed) && !isResumeBodyComplete(parsed)) {
          console.warn(`  ↻ resume ${id}: profile still thin — final refetch`);
          await sleep(800);
          html = await provider.fetchResumeHtml(sess, id, runtime);
          parsed = provider.parseResumeHtml(html, { sourceUrl: url, index: saved + 1, focusPosition: criteria.position || '-' });
          if (provider.finalizeCandidateRecord) parsed = provider.finalizeCandidateRecord(parsed);
        }
        opened += 1;
        // โปรไฟล์ไม่ครบไม่ทิ้งแล้ว — เก็บเป็น "ต้องตรวจเพิ่ม" พร้อมบอกว่าขาดช่องไหน (applyCompletenessGaps ด้านล่าง)
        let bodyGaps = resumeBodyGaps(parsed);
        if (bodyGaps.length) {
          reasonCounts.incomplete_profile = (reasonCounts.incomplete_profile || 0) + 1;
          // นับแยกว่าขาดช่องไหน — แยกได้ว่าคนกรอกไม่ครบจริง หรือตัวอ่านโปรไฟล์อ่านช่องนั้นไม่ออก
          for (const gap of bodyGaps) reasonCounts[`incomplete:${gap}`] = (reasonCounts[`incomplete:${gap}`] || 0) + 1;
          console.warn(`  ⚠ resume ${id}: ข้อมูลไม่ครบ (${bodyGaps.join(',')}) — เก็บไว้ให้คนตรวจ`);
        }
        const qualification = evaluateResumeQualification(parsed, {
          criteria: { ...criteria, ...localFilters },
          sourcingSpec: opts.qualificationSpec || {},
        });
        for (const reason of qualification.reasons) reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;

        // เปิดเผยข้อมูลติดต่อสำหรับคนที่ผ่านหรือต้องตรวจเพิ่ม — คนที่ reject ไม่เสียโควตา.
        // ไม่มีชื่อ นามสกุล = ไม่เข้าใบงานอยู่แล้ว (taskEntryGaps) ไม่ต้องเสียโควต้าเปิดเบอร์ (เจ้าของ 25 พ.ย. 2569)
        if (['qualified', 'needs_review'].includes(qualification.status) && provider.enrichContacts && hasFullName(parsed)) {
          await provider.enrichContacts(sess.request, id, parsed, { ...runtime, onJobthaiCredit: saveAccount });
          const hidden = parsed.contact_hidden === true;
          if (provider.finalizeCandidateRecord) parsed = provider.finalizeCandidateRecord(parsed);
          if (hidden) {
            contactHidden += 1;
            reasonCounts.contact_hidden = (reasonCounts.contact_hidden || 0) + 1;
            // 20 พ.ย. 2569: JobThai ตอบ Error แทนเบอร์ทุกคนตั้งแต่ 30 ต.ค. รอบหนึ่งเปิดไปถึง 51 โปรไฟล์โดยไม่ได้เบอร์สักคน
            if (contactHidden >= hiddenStopAt && contactShown === 0) stopHiddenContacts = true;
          } else if (!resumeContactGaps(parsed).length) {
            contactShown += 1;
            reasonCounts.contact_shown = (reasonCounts.contact_shown || 0) + 1;
          }
        }
        // Qualified delivery must also have contact; otherwise demote — never ship blank ☎.
        let finalQualification = qualification;
        if (qualification.status === 'qualified' && resumeContactGaps(parsed).length) {
          finalQualification = {
            ...qualification,
            status: 'needs_review',
            reasons: [...(qualification.reasons || []), 'missing_contact'],
          };
          reasonCounts.missing_contact = (reasonCounts.missing_contact || 0) + 1;
          console.warn(`  [${id}] qualified but no contact after enrich — demote to needs_review`);
        }

        // ไม่มีชื่อ นามสกุล หรือไม่มีทั้งเบอร์และอีเมลจริง = ไม่บันทึกลงฐานเลย ไม่ใส่ใบงาน (เจ้าของ 25 พ.ย. 2569: "ไม่เอามาเลย หนัก DB")
        // คนที่คลังมีชื่อ/เบอร์อยู่แล้ว (รอบนี้เว็บไม่โชว์) ใช้ของในคลังตัดสิน
        const stored = taskEntryGaps(parsed).length
          ? await storedIdentityByExternalId(connector.platform, provider.externalId(url)).catch(() => null)
          : null;
        const entryGaps = taskEntryGaps(withStoredIdentity(parsed, stored));
        if (entryGaps.length) {
          for (const gap of entryGaps) reasonCounts[`not_saved:${gap}`] = (reasonCounts[`not_saved:${gap}`] || 0) + 1;
          skippedExternalIds.add(String(id));
          filteredOut += 1;
          console.log(`  [${id}] ขาด${entryGaps.map((g) => (g === 'name' ? 'ชื่อ นามสกุล' : 'เบอร์และอีเมล')).join(' และ ')} — ไม่บันทึก`);
          return;
        }

        // Always download every listed attachment for saved rows (not profile-only).
        // Incomplete attachment sets are skipped — desk must never show rows without files.
        let assets = [];
        const attachOpts = { platform: connector.platform };
        const MAX_ATTACH_TRIES = 2;
        for (let attempt = 0; attempt < MAX_ATTACH_TRIES; attempt += 1) {
          if (!/jobthai/i.test(connector.platform) && (!Array.isArray(parsed.attachments) || !parsed.attachments.length)) {
            console.warn(`  ↻ resume ${id}: no attachment links — refetch HTML ${attempt + 1}/${MAX_ATTACH_TRIES}`);
            await sleep(700 + attempt * 300);
            html = await provider.fetchResumeHtml(sess, id, runtime);
            parsed = provider.parseResumeHtml(html, { sourceUrl: url, index: saved + 1, focusPosition: criteria.position || '-' });
            if (provider.finalizeCandidateRecord) parsed = provider.finalizeCandidateRecord(parsed);
            bodyGaps = resumeBodyGaps(parsed);
          }
          if (provider.collectAssetsForDb) {
            assets = await provider.collectAssetsForDb(sess.request, parsed, { profileOnly: false });
          }
          if (isResumeAttachmentsComplete(parsed, assets, attachOpts)) break;
          const gaps = resumeAttachmentGaps(parsed, assets, attachOpts);
          console.warn(`  ↻ resume ${id}: attachments incomplete (${gaps.join(',')}) — retry ${attempt + 1}/${MAX_ATTACH_TRIES}`);
          await sleep(800 + attempt * 400);
        }
        const attachmentGaps = resumeAttachmentGaps(parsed, assets, attachOpts);
        if (attachmentGaps.length) {
          reasonCounts.incomplete_attachments = (reasonCounts.incomplete_attachments || 0) + 1;
          console.warn(`  ⚠ resume ${id}: ไฟล์แนบไม่ครบ (${attachmentGaps.join(',')}) — เก็บไว้ให้คนตรวจ`);
        }
        finalQualification = applyCompletenessGaps(finalQualification, { bodyGaps, attachmentGaps });
        const { isNew, taskLink } = await withTransaction(async (client) => {
          const cand = await upsertCandidate(client, parsed, { platform: connector.platform, externalId: provider.externalId(url) });
          if (parsed.name_hidden) await markCandidateNameHidden(client, cand.id);
          const sourceId = await upsertSource(client, cand.id, {
            platform: connector.platform,
            connectorId: connector.id,
            externalId: provider.externalId(url),
            sourceUrl: url,
            runId,
            parseStatus: isResumeDeliveryComplete(parsed, assets, attachOpts) ? 'success' : (parsed.parse_status || 'partial'),
            rawText: parsed.raw_text,
            searchRank: sourceRankById.get(String(id)) ?? i + 1,
          });
          const taskLink = await linkCandidateToTask(client, {
            taskId: opts.taskId ?? null,
            candidateId: cand.id,
            sourceId,
            matchedPosition: criteria.position || criteria.keyword || null,
            qualification: finalQualification,
          });
          for (const a of assets) {
            if (a.sha256) await saveAsset(client, cand.id, sourceId, a);
          }
          return { ...cand, taskLink };
        });

        if (isNew) newCount += 1;
        else updatedCount += 1;
        if (finalQualification.status === 'qualified') qualified += 1;
        else if (finalQualification.status === 'needs_review') { needsReview += 1; filteredOut += 1; }
        else { rejected += 1; filteredOut += 1; }
        if (!taskLink.isNewForTask) {
          duplicate += 1;
          reasonCounts.duplicate = (reasonCounts.duplicate || 0) + 1;
        }
        // Progress and completion count only candidates newly qualified for this task.
        if (taskLink.becameQualified || !opts.taskId) saved += finalQualification.status === 'qualified' ? 1 : 0;
        if (opts.onProgress) await opts.onProgress(saved, target);
        const att = assets.filter((a) => a.kind === 'attachment' && a.download_status === 'success').length;
        console.log(`  [${saved}/${target}] ${parsed.name || '(no name)'} ${finalQualification.status} ${taskLink.isNewForTask ? (isNew ? 'NEW' : 'matched') : 'duplicate'} | ☎ ${parsed.phone || '-'} 📎 ${att}/${parsed.attachments?.length || 0}`);
        })(), CANDIDATE_TIMEOUT_MS, `resume_${id}`);
      } catch (e) {
        // เครดิตดูเบอร์ถึงยอดกันไว้ระหว่างรอบ — หยุดทั้งรอบ ไม่พักบัญชี
        if (e.stopRun) {
          status = 'failed';
          error = e.message;
          console.warn(`  [${connector.label}] ${e.message}`);
          break;
        }
        if (e.fatal) {
          status = 'cooldown';
          error = e.message;
          cooldownUntil = new Date(Date.now() + COOLDOWN_MS).toISOString();
          await setConnectorCooldown(connector.id, cooldownUntil);
          console.error(`  ⛔ soft-ban detected (${e.message}) — cooldown ${COOLDOWN_MS / 3600000}h`);
          break;
        }
        if (isSessionError(e) && sessionRelogins < MAX_SESSION_RELOGINS) {
          try {
            await refreshSession(e.message);
            i -= 1;
            continue;
          } catch (re) {
            failed += 1;
            console.error(`  id ${id}: relogin failed — ${re.message}`);
            continue;
          }
        }
        failed += 1;
        console.error(`  id ${id}: ${e.message}`);
      }
    }

    if (status === 'success' && saved < target) status = 'partial';
    if (localFilterActive) {
      console.log(`  [${connector.label}] สรุปกรอง: ผ่าน ${qualified} · ตรวจเพิ่ม ${needsReview} · ไม่ผ่าน ${rejected} · ซ้ำ ${duplicate}`);
      // บันทึกไว้ใน error field (ว่างอยู่) เมื่อได้ 0 — ให้หน้าเว็บอธิบายเหตุถูก
      if (saved - resumeFrom === 0 && filteredOut > 0 && !error) {
        error = summarizeRejections(found, opened, reasonCounts, needsReview);
      }
    }
  } catch (e) {
    error = e.message;
    if (e.fatal) {
      status = 'cooldown';
      cooldownUntil = new Date(Date.now() + COOLDOWN_MS).toISOString();
      await setConnectorCooldown(connector.id, cooldownUntil);
    } else {
      status = 'failed';
    }
    console.error(`  [${connector.label}] run error: ${e.message}`);
  } finally {
    clearInterval(heartbeatTimer);
    // Log out so the platform frees the single active session — otherwise the next
    // run's login collides and JobBKK renders resumes masked (contact hidden).
    if (provider.logout && activeContext) await provider.logout(activeContext, { debug: runtime.debug }).catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  return finalize();

  async function finalize() {
    await finishRun(runId, { status, requested, found, newCount, updatedCount, failed, error, opened, qualified, needsReview, rejected, duplicate, reasonCounts, skippedExternalIds });
    await recordResumeSearchAttempt({
      taskId: opts.taskId, runId, connectorId: connector.id, platform: connector.platform,
      jobFamily: opts.jobFamily, location: criteria.province, searchTerm: criteria.position || criteria.keyword || '',
      searchTier: opts.searchTier || 'direct', found, opened,
      unique: Math.max(0, opened - duplicate), qualified, needsReview, rejected, duplicate,
      quotaUsed: opened, durationSeconds: Math.max(0, Math.round((Date.now() - runStartedAt) / 1000)), reasonCounts,
      searchMetadata: searchFilters ? { strategies: searchFilters } : {},
    }).catch((e) => console.warn(`  [second-brain] บันทึก Search Attempt ไม่สำเร็จ: ${e.message}`));
    const hit = classifyScrapeOutcome({ error, opened, qualified, rejected });
    if (hit) {
      await recordScrapeFailureLesson({
        ...hit,
        taskId: opts.taskId ?? null,
        runId,
        platform: connector.platform,
        evidence: { status, qualified, opened, rejected },
      }).catch((e) => console.warn(`  [lesson] บันทึกบทเรียนความล้มเหลวไม่สำเร็จ: ${e.message}`));
      console.log(`  [lesson] จำแล้ว ${hit.key}: ${hit.prevention}`);
    }
    return { runId, status, found, newCount, updatedCount, failed, error, opened, qualified, needsReview, rejected, duplicate, reasonCounts, cooldownUntil, waitReason };
  }
}
