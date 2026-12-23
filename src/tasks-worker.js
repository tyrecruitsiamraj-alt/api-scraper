import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { closePool } from './db/pool.js';
import { PROJECT_ROOT } from './config.js';
import {
  candidatesByIds,
  listOcrBacklog,
  isTaskEnabled,
  bumpTaskProgress,
  countTaskCandidates,
  taskRoundStart,
  candidatesForRuns,
  claimTaskExecution,
  orphanedTaskRetryAt,
  dueTasks,
  extractedTextForCandidate,
  fillCandidateContacts,
  patchCandidateFromParsed,
  finishTask,
  getAssetContent,
  getCachedFamilyPlan,
  getConnector,
  markTaskRunning,
  pendingExtractionsForRuns,
  listZeroYieldSearchTerms,
  recommendedSourcingTerms,
  recentTermProbes,
  recoverStaleRunningTasks,
  saveTermProbe,
  saveCachedFamilyPlan,
  saveExtraction,
  setTaskAdjacentPlan,
  setTaskPhase,
  setTaskProgressTarget,
  taskCandidateStats,
  touchTask,
} from './db/repositories.js';
import { envInt, loadRuntime } from './config.js';
import { probeSearchTerms, runConnector } from './pipeline.js';
import { PROBE_CAP, PROBE_FRESH_DAYS, PROBE_MAX_TERMS, rankProbedTerms } from './core/term-probe.js';
import { extractAttachment } from './core/ollama.js';
import { hasPdfTool, ocrModel } from './core/ai-models.js';
import { contactsFromText } from './core/contacts.js';
import { finalizeCandidateRecord, hasUsefulEducation, hasUsefulWorkExperience } from './providers/jobbkk/parser.js';
import { acceptedPositionsForTitle, keepLevelTerms, qualifyingPositions, suggestAdjacentPositions, positionsFromDescription, titleUsableAsRole } from './core/job-family.js';
import { resolveSearchIdentityFromDescription } from '../web/lib/scrape-intake.js';
import { filterZeroYieldExpansionTerms } from './core/scrape-failure-learning.js';
import { isZeroYieldRound, zeroYieldNote } from './core/zero-yield.js';
import { bankLimit, matchBankCandidates, webSearchTarget } from './core/candidate-bank.js';
import { isNetworkError, networkRetryAt, nextQuotaReset, quotaWaitNote } from './core/scrape-task-result.js';
import { sendAlert } from './core/alert.js';
import { hostname } from 'node:os';

/**
 * Tasks worker — runs queued/due tasks as a full auto pipeline with live phases:
 *   scraping → ocr (AI extract attachments) → enrich (fill missing data) → done
 * Each phase reports progress via scrape_tasks.phase + progress_got/target so the
 * web UI can narrate ("กำลังดึง 7/15" → "กำลัง OCR 2/3" → "เติมข้อมูล 5/5" → เสร็จ).
 */

/** เติมช่องที่ว่างของผู้สมัครจากข้อความเรซูเม่ + ข้อความที่ OCR อ่านได้ — คืน true ถ้าเติมอะไรได้ */
async function enrichCandidate(c) {
  let filled = false;
  const ocrText = await extractedTextForCandidate(c.id);
  const raw = [c.raw_text || '', ocrText || ''].filter(Boolean).join('\n');
  const eduEmpty = !hasUsefulEducation(c.education);
  const workEmpty = !hasUsefulWorkExperience(c.work_experience);
  const needsBody = !c.phone || !c.email || !c.gender || !c.age || !c.address || !c.province
    || !c.desired_positions || !c.expected_salary || eduEmpty || workEmpty;
  if (raw && needsBody) {
    const repaired = finalizeCandidateRecord({
      name: c.full_name || '',
      prefix: c.prefix || '',
      first_name: c.first_name || '',
      last_name: c.last_name || '',
      phone: c.phone || '',
      email: c.email || '',
      line_id: c.line_id || '',
      gender: c.gender || '',
      age: c.age || '',
      birth_date: c.birth_date || '',
      nationality: c.nationality || '',
      religion: c.religion || '',
      height: c.height || '',
      weight: c.weight || '',
      marital_status: c.marital_status || '',
      military_status: c.military_status || '',
      vehicle: c.vehicle || '',
      driving_license: c.driving_license || '',
      driving_ability: c.driving_ability || '',
      address: c.address || '',
      province: c.province || '',
      intro: c.intro || '',
      desired_positions: c.desired_positions || '',
      desired_work_area: c.desired_work_area || '',
      job_type: c.job_type || '',
      expected_salary: c.expected_salary || '',
      available_start: c.available_start || '',
      education: Array.isArray(c.education) ? c.education : [],
      work_experience: Array.isArray(c.work_experience) ? c.work_experience : [],
      hard_skills: Array.isArray(c.hard_skills) ? c.hard_skills : [],
      soft_skills: Array.isArray(c.soft_skills) ? c.soft_skills : [],
      language_skills: Array.isArray(c.language_skills) ? c.language_skills : [],
      raw_text: raw,
    });
    await patchCandidateFromParsed(c.id, repaired);
    filled = true;
    c.phone = repaired.phone || c.phone;
    c.email = repaired.email || c.email;
    c.line_id = repaired.line_id || c.line_id;
  }
  if (!c.email || !c.phone || !c.line_id) {
    if (ocrText) {
      const found = contactsFromText(ocrText);
      const patch = {};
      if (!c.email && found.email) patch.email = found.email;
      if (!c.phone && found.phone) patch.phone = found.phone;
      if (!c.line_id && found.line_id) patch.line_id = found.line_id;
      if (Object.keys(patch).length && (await fillCandidateContacts(c.id, patch))) filled = true;
    }
  }
  return filled;
}

/**
 * อ่านไฟล์แนบที่ค้าง "รออ่าน" (ตอนเซิร์ฟเวอร์ AI ไม่มีโมเดล OCR / เครื่องไม่มีตัวแปลง PDF) ย้อนหลังทีละชุด
 * แล้วเติมข้อมูลผู้สมัครจากข้อความที่อ่านได้ — เรียกจาก runner เป็นระยะ
 */
export async function ocrBacklog({ limit = 20 } = {}) {
  if (!(await ocrModel())) return { read: 0, waiting: 'no_ocr_model' };
  const rows = await listOcrBacklog(limit, { includePdf: await hasPdfTool() });
  let read = 0;
  const touched = new Set();
  for (const a of rows) {
    const row = await getAssetContent(a.id);
    if (!row?.content) {
      await saveExtraction(a.id, { status: 'skipped:no_content' });
      continue;
    }
    const r = await extractAttachment(row.content, row.file_type);
    await saveExtraction(a.id, { text: r.text, structured: r.text ? { chars: r.text.length, model: r.model } : null, status: r.status });
    if (r.status === 'success') {
      read += 1;
      touched.add(a.candidate_id);
    }
  }
  for (const c of await candidatesByIds([...touched])) await enrichCandidate(c);
  return { read, tried: rows.length };
}

/** งานถูกปิดระหว่างรัน: กลับเป็น "ยังไม่เริ่ม" พร้อมเหตุ — กดรันใหม่ได้เมื่อเปิดงานอีกครั้ง */
async function finishStopped(t, runId) {
  const matchedTotal = await countTaskCandidates(t.id, t.roundSince).catch(() => 0);
  await bumpTaskProgress(t.id, matchedTotal);
  await finishTask(t.id, { status: 'idle', phase: 'idle', runId, error: 'หยุดแล้ว คนกดปิดงานนี้' });
  console.log(`  ${t.name}: หยุดแล้ว (ปิดงาน) ได้ ${matchedTotal} คน`);
  return { status: 'stopped', taskId: t.id, matchedTotal };
}

/** เวลาไทยแบบสั้น เช่น 29 ต.ค. 15:30 */
function bangkokTime(iso) {
  return new Date(iso).toLocaleString('th-TH', {
    timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * เครื่องเข้าเว็บหางานไม่ได้ → แจ้งคนดูแลเครื่อง ไม่เกิน 1 ครั้งต่อ 2 ชม. ต่อ process (ตรวจระบบ 5 ธ.ค. 2569)
 * งานรอคิวแล้วลองใหม่เองทุก 30 นาทีอยู่แล้ว แต่ไม่มีใครรู้ว่าเครื่องมีปัญหา: 3–4 ธ.ค. ล้ม 382 รอบเพราะ
 * ERR_CERT_AUTHORITY_INVALID (เน็ต/โปรแกรมบนเครื่องดักเว็บ https) ต้องมีคนไปแก้ที่เครื่อง
 */
const NETWORK_ALERT_EVERY_MS = 2 * 3_600_000;
let lastNetworkAlertAt = 0;
function alertNetworkDown(platform, rawError) {
  if (Date.now() - lastNetworkAlertAt < NETWORK_ALERT_EVERY_MS) return;
  lastNetworkAlertAt = Date.now();
  const machine = process.env.WORKER_NAME || hostname();
  const first = String(rawError ?? '').split('\n')[0].slice(0, 160);
  sendAlert(
    `⚠️ เครื่อง ${machine} เข้าเว็บหางาน (${platform}) ไม่ได้ งานค้นหาคนรอคิวอยู่\n` +
    `สาเหตุ: ${first}\n` +
    'ให้คนที่เครื่องเช็ก: เน็ต/Wi-Fi ที่ต่ออยู่ · โปรแกรมกันไวรัสหรือ proxy ที่ดักเว็บ https · วันเวลาของเครื่อง\n' +
    'ระบบลองใหม่เองทุก 30 นาที (แจ้งซ้ำไม่เกินทุก 2 ชม.)',
  ).catch(() => {});
}

/**
 * ลองค้นคำค้นทีละคำ (ดูแค่รายการผลค้น ไม่เปิดโปรไฟล์) แล้วเรียงคนเยอะก่อน · ผลที่ลองไว้ไม่เกิน PROBE_FRESH_DAYS วันใช้ซ้ำ
 * คืน { ranked, dropped, rows } — rows = ตัวเลขต่อคำไว้โชว์บนหน้างาน
 */
async function probeAndRankTerms(t, connector, criteria, terms, runtime) {
  const platform = connector.platform;
  const location = String((t.criteria || {}).province || '');
  const list = terms.slice(0, PROBE_MAX_TERMS);
  const counts = await recentTermProbes({ platform, location, terms: list, days: PROBE_FRESH_DAYS }).catch(() => new Map());
  const missing = list.filter((term) => !counts.has(term));
  if (missing.length) {
    console.log(`  🔎 ลองค้นก่อนเปิดโปรไฟล์ ${missing.length} คำ: ${missing.join(', ')}`);
    const fresh = await probeSearchTerms(connector, criteria, missing, runtime, { cap: PROBE_CAP, onHeartbeat: () => touchTask(t.id) });
    for (const [term, v] of fresh) {
      if (v.count == null) continue;
      counts.set(term, v);
      await saveTermProbe({ platform, location, term, count: v.count, capped: v.capped }).catch(() => {});
    }
  }
  const { ranked, dropped } = rankProbedTerms(list, counts);
  const rows = [...ranked, ...dropped].map((term) => ({ term, count: counts.get(term)?.count ?? null, capped: Boolean(counts.get(term)?.capped) }));
  // ทุกคำได้ 0 = ไม่มีคำไหนดีกว่ากัน คงลำดับเดิมให้รอบค้นจริงตัดสิน (ไม่ทิ้งงานทั้งใบ)
  if (!ranked.length) return { ranked: terms, dropped: [], rows };
  return { ranked: [...ranked, ...terms.slice(PROBE_MAX_TERMS)], dropped, rows };
}

export async function runTask(t, runtime) {
  const claimedTask = await claimTaskExecution(t.id);
  if (!claimedTask) {
    const retryAt = await orphanedTaskRetryAt(t.id);
    if (retryAt) {
      console.log(`  ${t.name}: งานค้างจากเครื่องที่เริ่มใหม่ — รอคืนงานแล้วค้นต่อ`);
      return { skipped: true, reason: 'task_orphaned', retryAt };
    }
    console.log(`  ${t.name}: skipped — another worker already owns this task`);
    return { skipped: true, reason: 'task_already_running' };
  }
  t = claimedTask;
  try {
  // งานจาก Jarvis: นับเฉพาะคนที่เจอหลังกดสั่งรอบนี้ — สั่งใหม่ = ค้นหาคนใหม่จริง ไม่เอาคนรอบก่อนมานับครบเป้า
  // (อยู่ใน try: อ่านไม่ได้ = งานล้มพร้อมเหตุ ไม่ค้างสถานะกำลังค้น)
  t = { ...claimedTask, roundSince: await taskRoundStart(claimedTask) };
  const connector = await getConnector(t.connector_id);
  if (!connector) {
    await finishTask(t.id, { status: 'error', phase: 'error', error: 'connector missing' });
    return { status: 'error', error: 'connector missing', taskId: t.id };
  }

  const target = t.mode === 'count' ? t.target_count || connector.scrape_limit : connector.scrape_limit;
  let alreadyMatched = t.mode === 'count' ? await countTaskCandidates(t.id, t.roundSince).catch(() => 0) : 0;
  if (t.mode === 'count' && alreadyMatched >= target) {
    await setTaskPhase(t.id, 'done', target);
    await bumpTaskProgress(t.id, alreadyMatched);
    await finishTask(t.id, { status: 'done', phase: 'done', runId: t.last_run_id, error: null });
    console.log(`  ${t.name}: ครบเป้าแล้ว ${alreadyMatched}/${target} Resume (ไม่ค้นซ้ำ)`);
    return { status: 'done', taskId: t.id, matchedTotal: alreadyMatched, target };
  }
  let remainingTarget = Math.max(1, target - alreadyMatched);
  const criteria = { ...(t.criteria || {}), maxCandidates: remainingTarget, updatedSince: t.updated_since ?? undefined };
  delete criteria.job_description; // meta ของโหมดเนื้องาน — ไม่ส่งเข้า connector
  // ทุก retry เริ่ม search page ใหม่ แต่จำนวนผลลัพธ์อิงตาราง dedupe ของ task
  // จึงไม่ skip ตาม progress เดิม (ซึ่งเคยทำให้ Resume ต้นหน้าเว็บหายไปหลัง retry).
  const resumeFrom = 0;

  // ---- โหมดเนื้องาน: แปลง "เนื้องาน" → ชุดคำค้นตำแหน่ง ก่อนเริ่ม scrape ----
  // วางแผนจากเนื้องานเมื่อยังไม่มีตำแหน่งจริง หรือ keyword/position ไม่ grounded ในเนื้องาน
  // (เช่น คำค้น "ไฟฟ้า" กับงานระบบสุขาภิบาล) — แล้ววนค้นจนครบ target
  let descPositions = null;
  let qualificationSpec = t.adjacent_plan?.sourcing_spec || {};
  let jobFamily = t.adjacent_plan?.family || '';
  const searchIdentity = resolveSearchIdentityFromDescription(t.criteria || {});
  const jobDesc = searchIdentity.jobDesc;
  if (!searchIdentity.searchTitle && criteria.position) {
    delete criteria.position;
  }
  if (searchIdentity.planFromDescription) {
    await setTaskPhase(t.id, 'planning', 0);
    console.log(`  🧠 แปลงเนื้องาน → ตำแหน่ง: "${jobDesc.slice(0, 60)}${jobDesc.length > 60 ? '…' : ''}"`);
    let dp = null;
    try {
      dp = await positionsFromDescription({ description: jobDesc, province: (t.criteria || {}).province, platform: connector.platform, title: searchIdentity.searchTitle });
    } catch (e) {
      console.warn(`  แปลงเนื้องานล้มเหลว: ${e.message}`);
    }
    if (dp?.positions?.length) {
      descPositions = dp.positions;
      jobFamily = dp.family || '';
      const normalizedDescription = jobDesc.toLocaleLowerCase('th-TH');
      const aiFilters = (dp.hardFilters || []).map((filter) => {
        const evidenceTerms = Array.isArray(filter?.evidence_terms) ? filter.evidence_terms : [];
        const value = String(filter?.value || '').toLocaleLowerCase('th-TH');
        const valueIsGrounded = Boolean(value) && normalizedDescription.includes(value);
        const explicitMandatory = /ต้องมี|จำเป็นต้อง|หากไม่มี|ไม่รับ|ไม่พิจารณา/u.test(normalizedDescription);
        const groundedCredential = valueIsGrounded && /ใบขับขี่|ใบอนุญาต|ใบรับรอง|license|certificate/iu.test(value);
        const everyTermIsExplicit = evidenceTerms.length > 1
          && evidenceTerms.every((term) => normalizedDescription.includes(String(term).toLocaleLowerCase('th-TH')));
        return {
          ...filter,
          match_mode: everyTermIsExplicit ? 'all' : 'any',
          is_hard: groundedCredential || explicitMandatory,
        };
      });
      qualificationSpec = {
        job_dna: dp.jobDna || '',
        // A recruiter does not reject a relevant resume merely because it omits
        // a skill/experience phrase. Only explicitly mandatory or grounded
        // licence requirements are hard gates; the rest rank the shortlist.
        hard_filters: aiFilters.filter((filter) => filter.is_hard),
        soft_scores: aiFilters.filter((filter) => !filter.is_hard),
        // ชื่อตำแหน่งเต็มในใบขอนับว่าตรงสายเสมอ · คำกว้างอย่าง "ช่างเทคนิค" ใช้ค้นได้แต่ไม่นับผ่าน (11 ธ.ค. 2569)
        accepted_positions: qualifyingPositions(dp.positions, dp.titleTerm),
      };
      try {
        const learned = await recommendedSourcingTerms({
          jobFamily, location: (t.criteria || {}).province || '', platform: connector.platform, limit: 5,
        });
        // งานระดับหัวหน้า: คำที่เคยได้คนเยอะในสายงานเดียวกันมักเป็นระดับพนักงาน — ไม่เติม
        const learnedTerms = keepLevelTerms(learned.map((x) => x.search_term), dp.level).filter((x) => x && !descPositions.includes(x));
        if (learnedTerms.length) {
          descPositions = [...descPositions, ...learnedTerms];
          console.log(`  🧠 Second Brain เพิ่มคำค้นที่มี Qualified Yield ดี: ${learnedTerms.join(', ')}`);
        }
        descPositions = await skipZeroYieldExpansionTerms(descPositions, {
          jobFamily,
          platform: connector.platform,
          location: (t.criteria || {}).province || '',
          keepTerms: [descPositions[0]],
        });
      } catch { /* fail-soft */ }
      // Do not append family-wide trend terms automatically. A broad family can
      // contain roles that share a technical/service gate but are not valid
      // substitutes (for example Data Tester and aircraft technician). Trends
      // may inform wording, but sourcing expansion must remain role-safe.
      // ลองค้นทุกคำก่อนเปิดโปรไฟล์ (เจ้าของ 16 ธ.ค. 2569): คำที่เว็บไม่เจอใครตัดทิ้ง · คนเยอะค้นก่อน
      let probe = null;
      try {
        probe = await probeAndRankTerms(t, connector, criteria, descPositions, runtime);
        if (probe.ranked.length) descPositions = probe.ranked;
        if (probe.dropped.length) console.log(`  🔎 ตัดคำที่ค้นแล้วไม่เจอใคร: ${probe.dropped.join(', ')}`);
      } catch (e) {
        console.warn(`  🔎 ลองค้นคำค้นไม่สำเร็จ (${e.message}) — ค้นตามลำดับที่ AI เสนอ`);
      }
      criteria.position = descPositions[0]; // ตำแหน่งแรก (คนเยอะสุดจากการลองค้น) = base scrape
      console.log(`  🧭 ${dp.familyLabel || ''} → [${descPositions.join(', ')}]`);
      try {
        await setTaskAdjacentPlan(t.id, {
          family: dp.family, family_label: dp.familyLabel, reason: dp.reason, model: dp.model,
          from_description: jobDesc, positions: descPositions, target, sourcing_spec: qualificationSpec,
          ...(probe ? { probe: probe.rows, probe_dropped: probe.dropped } : {}),
        });
      } catch { /* non-fatal */ }
    } else if (titleUsableAsRole(searchIdentity.searchTitle) || searchIdentity.keyword) {
      // AI ปิด/ล้ม → ค้นด้วยชื่อตำแหน่ง/คำค้นที่คนใส่ในใบขอ (เนื้องานทั้งก้อนใช้เป็นคำค้นไม่ได้ เว็บไม่รับ)
      // ชื่อใบที่ไม่ใช่ชื่อตำแหน่ง เช่น "ทั่วไป" ไม่เอามาค้น (15 ธ.ค. 2569)
      const fallbackTitle = titleUsableAsRole(searchIdentity.searchTitle) ? searchIdentity.searchTitle : '';
      if (fallbackTitle) criteria.position = fallbackTitle;
      else {
        delete criteria.position;
        criteria.keyword = searchIdentity.keyword;
      }
      console.warn(`  ⚠️ แปลงเนื้องานไม่ได้ (AI ปิด/ล้ม) — ค้นด้วยตำแหน่งในใบขอ "${fallbackTitle || searchIdentity.keyword}"`);
    } else {
      const error = 'AI แปลงเนื้องานเป็นชื่อตำแหน่งไม่ได้ และใบขอไม่มีชื่อตำแหน่ง ใส่ชื่อตำแหน่งแล้วกดรันใหม่';
      await finishTask(t.id, { status: 'error', phase: 'error', runId: t.last_run_id, error });
      console.warn(`  ${t.name}: ${error}`);
      return { status: 'error', error, taskId: t.id };
    }
    if (descPositions && !searchIdentity.grounded && criteria.keyword) {
      console.log(`  🧠 ไม่ใช้คำค้น "${searchIdentity.keyword}" เพราะไม่ตรงเนื้องาน`);
      delete criteria.keyword;
    }
  }

  // งานที่คนกรอกชื่อตำแหน่งตรง ๆ ก็ต้องมี Role Gate เช่นเดียวกับงานที่ AI
  // แปลงจากเนื้องาน ไม่เช่นนั้น Resume ทุกคนจะได้ 100 ทั้งที่ยังไม่เคยตรวจว่า
  // อยู่สายงานเดียวกัน คะแนนนี้ผูกเฉพาะ task จึงไม่เปลี่ยนข้อมูลผู้สมัครกลาง.
  const directPosition = String(criteria.position || criteria.keyword || '').trim();
  if (directPosition && !(qualificationSpec.accepted_positions || []).length) {
    qualificationSpec = {
      ...qualificationSpec,
      accepted_positions: acceptedPositionsForTitle(directPosition),
      scorecard_version: 'candidate-fit-v1',
    };
  }

  // ---- phase 0: คลังผู้สมัคร — คนที่เจอบนเว็บไม่เกิน 30 วันและยังไม่ได้ส่งใบอื่น เติมได้ไม่เกินครึ่งเป้า ----
  // ที่เหลือทุกใบต้องค้นเว็บใหม่ (เจ้าของ 18 พ.ย. 2569: โทรไปคนจากคลังหลายคนได้งานแล้ว)
  if (t.mode === 'count') {
    const bankRoom = Math.min(remainingTarget, Math.max(0, bankLimit(target) - alreadyMatched));
    if (bankRoom > 0) {
      try {
        // เนื้องานไม่ส่งเข้าเว็บ (ลบออกจาก criteria แล้ว) แต่คลังต้องใช้เทียบ
        const bankCriteria = { ...criteria, job_description: searchIdentity.jobDesc || (t.criteria || {}).job_description };
        const bank = await matchBankCandidates({ taskId: t.id, criteria: bankCriteria, qualificationSpec, target: bankRoom });
        const jdNote = bank.jdUnavailable ? ' · AI เทียบเนื้องานไม่ได้ ไม่เติมจากคลังรอบนี้' : bank.rejectedByJd ? ` · ไม่ตรงเนื้องาน ${bank.rejectedByJd} คน` : '';
        console.log(`  📚 คลังผู้สมัคร: ดู ${bank.scanned} คน · ผ่านเกณฑ์เพิ่ม ${bank.qualified} คน (เติมได้ไม่เกิน ${bankRoom})${jdNote}`);
      } catch (e) {
        console.warn(`  📚 คลังผู้สมัคร: ค้นไม่สำเร็จ (${e.message}) — ไปค้นเว็บต่อ`);
      }
    }
    alreadyMatched = await countTaskCandidates(t.id, t.roundSince).catch(() => alreadyMatched);
    remainingTarget = webSearchTarget(target, alreadyMatched);
    criteria.maxCandidates = remainingTarget;
  }

  // ---- phase 1: scrape ----
  await markTaskRunning(t.id, target);
  if (alreadyMatched > 0) await bumpTaskProgress(t.id, alreadyMatched);
  console.log(`▶ ${t.name} → ${connector.label} (ต้องการ ${target} · มีแล้ว ${alreadyMatched} · ค้นเพิ่ม ${remainingTarget})`);
  const r = await runConnector(connector, criteria, runtime, {
    taskId: t.id,
    qualificationSpec,
    jobFamily,
    searchTier: 'direct',
    resumeFrom,
    onTarget: () => setTaskProgressTarget(t.id, target),
    onProgress: (got) => bumpTaskProgress(t.id, Math.min(target, alreadyMatched + got)),
    onHeartbeat: () => touchTask(t.id),
    onPhase: (phase) => setTaskPhase(t.id, phase, 0),
  });

  if (r.status === 'stopped') return finishStopped(t, r.runId);
  // โควต้าค้นหาวันนี้เต็ม = รอคิว ค้นต่อเองเมื่อโควต้านับใหม่ ไม่ตีกลับ (เจ้าของ 8 ธ.ค. 2569)
  // 26 พ.ย. เคยเปลี่ยนเป็นตีกลับเพราะ Jarvis ขึ้นแค่ "กำลังทำ" คนสั่งไม่รู้ว่ารออยู่ → ตอนนี้ Jarvis โชว์เหตุ "รอคิว … จะค้นต่อเอง <วันเวลา>"
  if (r.status === 'cooldown' && r.waitReason === 'daily_cap') {
    const retryAt = nextQuotaReset();
    const error = quotaWaitNote(retryAt);
    await finishTask(t.id, { status: 'queued', phase: 'idle', runId: r.runId, error });
    console.log(`  ${t.name}: ${error} (${String(r.error ?? '').slice(0, 120)})`);
    return { status: 'error', runStatus: 'quota_wait', cooldownUntil: retryAt.toISOString(), error, runId: r.runId, taskId: t.id };
  }
  // เครื่องเข้าเว็บหางานไม่ได้ = รอคิว ลองใหม่เอง ไม่ใช่ใบขอผิด (ดู isNetworkError)
  if (r.status === 'failed' && isNetworkError(r.error)) {
    const retryAt = networkRetryAt();
    const error = `รอคิว: เครื่องค้นหาเข้าเว็บหางานไม่ได้ จะลองใหม่เอง ${bangkokTime(retryAt.toISOString())}`;
    await finishTask(t.id, { status: 'queued', phase: 'idle', runId: r.runId, error });
    console.log(`  ${t.name}: ${error} (${String(r.error).split('\n')[0].slice(0, 120)})`);
    alertNetworkDown(connector.platform, r.error);
    return { status: 'error', runStatus: 'offline', cooldownUntil: retryAt.toISOString(), error, runId: r.runId, taskId: t.id };
  }
  if (r.status === 'failed' || r.status === 'cooldown') {
    const until = r.status === 'cooldown' && r.cooldownUntil ? bangkokTime(r.cooldownUntil) : null;
    const error = until
      ? `${r.error ?? 'บัญชีถูกพัก'} · บัญชีพักถึง ${until} ระบบจะค้นต่อเองหลังเวลานั้น`
      : r.error ?? 'run failed';
    await finishTask(t.id, {
      status: 'error',
      phase: 'error',
      runId: r.runId,
      error,
    });
    console.log(`  ${t.name}: ${r.status} (${error})`);
    return {
      status: 'error',
      runStatus: r.status,
      cooldownUntil: r.cooldownUntil ?? null,
      error,
      runId: r.runId,
      taskId: t.id,
    };
  }

  // ---- phase 1b: expand to adjacent positions if we came up short (auto 🟢) ----
  // A run may spawn several scrape_runs (base + expansions), so OCR/enrich below
  // must cover EVERY run, not just the first.
  const runIds = [r.runId];
  let savedTotal = await countTaskCandidates(t.id, t.roundSince).catch(() => alreadyMatched + r.newCount + r.updatedCount);
  // เปิดเยอะแล้วผ่าน 0 = เงื่อนไขผิด ไม่ใช่คำค้น — ไม่วนตำแหน่งอื่นด้วยเงื่อนไขเดิม (เผาโควตาเปล่า)
  let zeroYieldRound = isZeroYieldRound(r, remainingTarget) ? r : null;
  if (zeroYieldRound) {
    console.warn(`  ${t.name}: เปิด ${r.opened} ใบ ผ่าน 0 — ไม่ขยายตำแหน่ง รอแก้เงื่อนไข`);
  } else if (descPositions && descPositions.length > 1 && savedTotal < target && r.status !== 'cooldown') {
    // โหมดเนื้องาน: วนตำแหน่งที่เหลือ (ที่ AI เสนอ) จนครบ target
    try {
      const base = { ...(t.criteria || {}) };
      delete base.job_description;
      const res = await scrapePositionList({
        t, connector, target, savedTotal, runtime, runIds,
        positions: descPositions.slice(1), platform: connector.platform, base, maxRounds: descPositions.length,
        qualificationSpec, jobFamily,
      });
      savedTotal = res.savedTotal;
      zeroYieldRound = res.zeroYieldRound;
    } catch (e) {
      console.warn(`  ${t.name}: เนื้องาน-ขยายตำแหน่งข้าม — ${e.message}`);
    }
  } else if (t.expand_adjacent && savedTotal < target && r.status !== 'cooldown') {
    try {
      const res = await expandAdjacent({ t, connector, target, savedTotal, runtime, runIds, qualificationSpec, jobFamily });
      savedTotal = res.savedTotal;
      zeroYieldRound = res.zeroYieldRound;
    } catch (e) {
      console.warn(`  ${t.name}: adjacent expansion skipped — ${e.message}`);
    }
  }

  // คนกดปิดงานระหว่างค้นตำแหน่งใกล้เคียง — จบตรงนี้ ไม่ทำ OCR/เติมข้อมูลต่อ
  if (!(await isTaskEnabled(t.id).catch(() => true))) return finishStopped(t, runIds[runIds.length - 1]);

  // ---- phase 2: OCR attachments scraped by all runs ----
  const pending = await pendingExtractionsForRuns(runIds);
  await setTaskPhase(t.id, 'ocr', pending.length);
  console.log(`  OCR: ${pending.length} attachment(s)`);
  let oc = 0;
  for (const a of pending) {
    const row = await getAssetContent(a.id);
    if (row?.content) {
      const { text, status, model } = await extractAttachment(row.content, row.file_type);
      await saveExtraction(a.id, { text, structured: text ? { chars: text.length, model } : null, status });
    } else {
      await saveExtraction(a.id, { status: 'skipped:no_content' });
    }
    await bumpTaskProgress(t.id, (oc += 1));
  }

  // ---- phase 3: enrich — repair blank fields from raw_text + OCR contacts ----
  const cands = await candidatesForRuns(runIds);
  await setTaskPhase(t.id, 'enrich', cands.length);
  console.log(`  enrich: ${cands.length} candidate(s)`);
  let i = 0;
  let filled = 0;
  for (const c of cands) {
    if (await enrichCandidate(c)) filled += 1;
    await bumpTaskProgress(t.id, (i += 1));
  }

  const matchedTotal = t.mode === 'count' ? await countTaskCandidates(t.id, t.roundSince).catch(() => savedTotal) : savedTotal;
  const qualificationStats = await taskCandidateStats(t.id, t.roundSince).catch(() => ({ qualified: matchedTotal, needs_review: 0, rejected: 0, total: matchedTotal }));
  // สั่งซ้ำแล้วได้คนใหม่ไม่ถึงเป้า แต่ยอดผ่านเกณฑ์รวมทุกรอบของใบนี้ถึงเป้าแล้ว = ครบ (เจ้าของ 23 ธ.ค. 2569)
  // ยังค้นหาคนใหม่ตามเป้าของรอบเหมือนเดิม เปลี่ยนแค่สถานะตอนจบ · LAO6912013 รวม 26/10 แต่รอบสั่งซ้ำได้ 6 เลยขึ้นไม่ครบ
  // นิยามเดียวกับ scrapeOutcome() ที่เขียนผลกลับใบ Jarvis (qualified_total)
  const allMatched = t.mode === 'count' && t.roundSince && matchedTotal < target
    ? await countTaskCandidates(t.id, null).catch(() => matchedTotal)
    : matchedTotal;
  const complete = t.mode !== 'count' || matchedTotal >= target || allMatched >= target;
  const resultStatus = complete ? 'done' : 'partial';
  const resultNote = complete
    ? null
    : zeroYieldRound
      ? zeroYieldNote(zeroYieldRound)
      : `ยังไม่ครบเป้า: ผ่านเกณฑ์ไม่ซ้ำ ${matchedTotal}/${target} · ต้องตรวจเพิ่ม ${qualificationStats.needs_review} · ไม่ผ่าน ${qualificationStats.rejected} — ระบบค้นครบทุกตำแหน่งที่ตรง Job Family ในรอบนี้แล้ว`;
  // ครบด้วยยอดรวม: แถบความคืบหน้าโชว์ยอดรวม ไม่ใช่ "6/10" คู่กับคำว่าเสร็จ
  const shownGot = complete && matchedTotal < target ? allMatched : matchedTotal;
  await setTaskPhase(t.id, resultStatus, target);
  await bumpTaskProgress(t.id, shownGot);
  await finishTask(t.id, {
    status: resultStatus,
    phase: resultStatus,
    runId: r.runId,
    error: resultNote,
  });
  console.log(`  ${t.name}: ${resultStatus} | ผ่าน ${matchedTotal}/${target}${shownGot !== matchedTotal ? ` (รวมทุกรอบ ${shownGot})` : ''} · ตรวจเพิ่ม ${qualificationStats.needs_review} · ไม่ผ่าน ${qualificationStats.rejected} across ${runIds.length} run(s) | ocr ${pending.length} | enriched ${filled}`);
  return {
    status: resultStatus,
    taskId: t.id,
    runId: r.runId,
    matchedTotal,
    target,
    qualificationStats,
  };
  } catch (error) {
    // An unexpected provider/browser/network exception used to leave the task
    // permanently "running". The queue would retry, fail to claim the task,
    // and eventually surface task_already_running even though no work remained.
    const message = String(error?.message ?? error).slice(0, 1500);
    await finishTask(t.id, {
      status: 'error',
      phase: 'error',
      error: message,
    }).catch((finishError) => {
      console.error(`  ${t.name}: could not release failed task: ${finishError.message}`);
    });
    throw error;
  }
}

const MAX_ADJACENT_ROUNDS = envInt('MAX_ADJACENT_ROUNDS', 6);

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/** Skip expansion terms that already opened many resumes and qualified none. Keep the original search term. */
async function skipZeroYieldExpansionTerms(positions, { jobFamily, platform, location, keepTerms = [] }) {
  const list = (Array.isArray(positions) ? positions : []).map((item) => String(item || '').trim()).filter(Boolean);
  if (!list.length || !jobFamily || !platform) return list;
  const dead = await listZeroYieldSearchTerms({ jobFamily, platform, location }).catch(() => []);
  if (!dead.length) return list;
  const kept = filterZeroYieldExpansionTerms(list, dead, keepTerms);
  const skipped = list.filter((term) => !kept.includes(term));
  if (skipped.length) {
    console.log(`  [lesson] ข้ามคำค้นที่เปิดมากแล้วผ่าน 0: ${skipped.join(', ')}`);
  }
  return kept;
}

/**
 * วน scrape ตามรายชื่อตำแหน่ง (positions) จนครบ target / หมดตำแหน่ง / เจอ daily cap.
 * ใช้ร่วมกันทั้งโหมดขยายตำแหน่งใกล้เคียง (expandAdjacent) และโหมดเนื้องาน.
 * JobBKK ค้นได้ 3 ตำแหน่ง/ครั้ง, JobThai 1 ตำแหน่ง/ครั้ง.
 * หยุดก่อนครบเมื่อรอบไหนเปิดเยอะแล้วผ่าน 0 (zeroYieldRound) — เงื่อนไขผิด ตำแหน่งถัดไปก็ตกเหมือนกัน
 * @returns {Promise<{ savedTotal:number, used:string[], zeroYieldRound: object|null }>}
 */
async function scrapePositionList({ t, connector, target, savedTotal, runtime, runIds, positions, platform, base, maxRounds, qualificationSpec = {}, jobFamily = '' }) {
  const original = String((t.criteria || {}).position || (t.criteria || {}).keyword || '').trim();
  const list = await skipZeroYieldExpansionTerms(
    Array.isArray(positions) ? positions.filter(Boolean) : [],
    {
      jobFamily,
      platform,
      location: (t.criteria || {}).province || '',
      keepTerms: [original, positions?.[0]].filter(Boolean),
    },
  );
  const batches = platform === 'jobbkk' ? chunk(list, 3) : list.map((g) => [g]);
  const cap = maxRounds ?? batches.length;
  const used = [];
  let zeroYieldRound = null;
  for (const batch of batches.slice(0, cap)) {
    if (savedTotal >= target) break;
    const remaining = target - savedTotal;
    const savedBefore = savedTotal;
    const crit = { ...base, position: batch.join('\n'), maxCandidates: remaining };
    delete crit.keyword; // ขยายด้วยตำแหน่ง — keyword ทักษะเดิมจะทำให้แคบเกิน
    delete crit.job_description;
    console.log(`  ↳ ค้น [${batch.join(', ')}] (ต้องการอีก ${remaining})`);
    const er = await runConnector(connector, crit, runtime, {
      taskId: t.id,
      qualificationSpec,
      jobFamily,
      searchTier: 'green',
      onTarget: () => setTaskProgressTarget(t.id, target), // คงเป้ารวมบน progress bar
      onProgress: (got) => bumpTaskProgress(t.id, savedBefore + got),
      onHeartbeat: () => touchTask(t.id),
      onPhase: (phase) => setTaskPhase(t.id, phase, target),
    });
    runIds.push(er.runId);
    savedTotal = await countTaskCandidates(t.id, t.roundSince).catch(() => savedTotal + (er.newCount || 0) + (er.updatedCount || 0));
    await bumpTaskProgress(t.id, Math.min(target, savedTotal));
    used.push(...batch);
    if (er.status === 'cooldown') { // daily cap reached — stop
      console.warn(`  ↳ หยุดค้น: ${er.error || 'daily cap'}`);
      break;
    }
    if (isZeroYieldRound(er, remaining)) {
      zeroYieldRound = er;
      console.warn(`  ↳ หยุดค้น: เปิด ${er.opened} ใบ ผ่าน 0 — เงื่อนไขเดิมจะคัดออกเหมือนเดิม`);
      break;
    }
  }
  return { savedTotal, used, zeroYieldRound };
}

/**
 * Auto-expand a short scrape to adjacent positions in the SAME Job Family.
 * Asks the AI (cached) which positions are 🟢/🟡/🔴, then scrapes the 🟢 ones
 * until we hit target, run out of green, or the daily cap is reached. 🟡/🔴 are
 * only recorded as suggestions (not auto-run). Returns the updated saved total.
 */
async function expandAdjacent({ t, connector, target, savedTotal, runtime, runIds, qualificationSpec = {}, jobFamily = '' }) {
  const base = { ...(t.criteria || {}) };
  const position = String(base.position || '').trim();
  const keyword = String(base.keyword || '').trim();
  const posNorm = (position || keyword).toLowerCase();
  const platform = connector.platform;
  if (!posNorm) return { savedTotal, zeroYieldRound: null };

  let plan = null;
  try {
    plan = await getCachedFamilyPlan(posNorm, platform);
  } catch { /* cache miss ok */ }
  if (!plan) {
    plan = await suggestAdjacentPositions({ position, keyword, province: base.province, platform });
    if (plan) { try { await saveCachedFamilyPlan(posNorm, platform, plan); } catch { /* non-fatal */ } }
  }
  if (!plan) return { savedTotal, zeroYieldRound: null }; // AI off / failed → no expansion

  const green = Array.isArray(plan.tiers?.green) ? plan.tiers.green : [];
  console.log(`  🧭 Job Family ${plan.familyLabel || plan.family} → 🟢 [${green.join(', ') || '—'}]`);

  const { savedTotal: newTotal, used: usedGreen, zeroYieldRound } = await scrapePositionList({
    t, connector, target, savedTotal, runtime, runIds,
    positions: green, platform, base, maxRounds: MAX_ADJACENT_ROUNDS,
    qualificationSpec, jobFamily: jobFamily || plan.family || '',
  });
  savedTotal = newTotal;

  try {
    await setTaskAdjacentPlan(t.id, {
      family: plan.family,
      family_label: plan.familyLabel,
      gate: plan.gate,
      reason: plan.reason,
      model: plan.model,
      expanded_green: usedGreen,
      suggested: { yellow: plan.tiers?.yellow ?? [], red: plan.tiers?.red ?? [], excluded: plan.tiers?.excluded ?? [] },
      filled: savedTotal,
      target,
    });
  } catch (e) {
    console.warn(`  adjacent_plan save failed: ${e.message}`);
  }

  return { savedTotal, zeroYieldRound };
}

/**
 * Run all queued/due tasks once. Exported for the web UI (no subprocess spawn).
 *
 * Concurrency guard = a lock FILE judged stale by mtime (not PID). The old check
 * used process.kill(pid,0), which gave false positives when the OS reused the dead
 * worker's PID for an unrelated process → the worker refused to run and tasks hung
 * forever. Here a lock older than LOCK_STALE_MS is treated as abandoned (crashed
 * worker) and reclaimed. No PID match, no DB connection held — nothing to leak.
 */
const LOCK_STALE_MS = 10 * 60_000; // 10 min — longer than any normal run
export async function runDueTasksOnce() {
  const lockPath = resolve(PROJECT_ROOT, 'output', 'worker.lock');
  mkdirSync(resolve(PROJECT_ROOT, 'output'), { recursive: true });
  if (existsSync(lockPath) && Date.now() - statSync(lockPath).mtimeMs < LOCK_STALE_MS) {
    console.log('tasks-worker: another instance is running — exit');
    return;
  }
  writeFileSync(lockPath, `${process.pid} ${new Date().toISOString()}`);
  try {
    await runDueTasksOnceInner();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

async function runDueTasksOnceInner() {
  const runtime = loadRuntime();
  const recovered = await recoverStaleRunningTasks(10);
  for (const t of recovered) console.log(`  ↻ recovered stale task: ${t.name}`);
  const tasks = await dueTasks();
  console.log(`\n=== tasks-worker: ${tasks.length} task(s) due ===`);
  for (const t of tasks) {
    try {
      await runTask(t, runtime);
    } catch (e) {
      await finishTask(t.id, { status: 'error', phase: 'error', error: String(e.message).slice(0, 200) });
      console.error(`  ${t.name} failed: ${e.message}`);
    }
  }
  await closePool();
}

function isCliMain() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isCliMain()) {
  runDueTasksOnce().catch(async (e) => {
    console.error('tasks-worker failed:', e.message);
    await closePool();
    process.exit(1);
  });
}
