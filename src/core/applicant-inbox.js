/**
 * ดึงคนที่สมัครเข้ามาเองที่ประกาศงานของเรา (กล่องใบสมัคร JobBKK / JobThai) เข้าคลังผู้สมัคร — เจ้าของสั่ง 2 ธ.ค. 2569
 *
 * - รอบละหนึ่งบัญชี ไล่รายชื่อจากใหม่ไปเก่า เปิดเฉพาะใบที่ยังไม่เคยดึง
 * - ใบสมัครเปิดดูฟรี ไม่ใช่การเปิดเรซูเม่จากการค้น → ไม่นับในโควต้าเปิดโปรไฟล์ต่อวัน (scrape_runs.opened_count = 0)
 * - เก็บเป็นคลังกลาง ไม่ผูกใบงาน/ใบขอ · ทุกใบมีแถวใน applicant_applications ไว้ติดป้าย "สมัครเอง" บนหน้าผู้สมัคร
 * - คนที่ไม่มีชื่อ-นามสกุล หรือไม่มีเบอร์/อีเมลจริง ไม่บันทึกผู้สมัคร (กติกาเดียวกับการค้น 25 พ.ย. 2569) แต่จดใบไว้ว่าข้าม
 */
import { createHash, randomUUID } from 'node:crypto';
import { RateLimiter } from './anti-ban.js';
import { resumeContactGaps, taskEntryGaps } from './resume-completeness.js';
import { fileKind, MAX_FILE_BYTES } from './resume-files.js';
import { inboxAccountLabel } from './applicant-inbox-label.js';
import { APPLICANT_INBOX_DDL } from '../db/applicant-inbox-ddl.js';
import { RESUME_UPLOADS_DDL } from '../db/resume-uploads-ddl.js';
import {
  applicationHeader, applicationPageUrl, fetchJobthaiApplicationFiles, fetchJobthaiApplicationResume, listJobthaiApplications,
} from '../providers/jobthai/applications.js';
import { fetchJobbkkApplicationResume, listJobbkkApplications } from '../providers/jobbkk/applications.js';

/** รอบดึงต่อวัน (เวลาไทย) — เจ้าของเลือก 08:00 และ 17:00 */
export const APPLICANT_INBOX_HOURS = [8, 17];
/** เปิดได้ไม่เกินนี้ต่อรอบ (รอบแรกมีใบย้อนหลังหลายร้อย) ที่เหลือรอบถัดไปดึงต่อ */
export const APPLICANT_INBOX_MAX_OPEN = 300;

/** ท้ายหมายเหตุของใบที่ข้ามเพราะยังดึงไฟล์แนบไม่ได้ — เว็บไหนดึงไฟล์ได้แล้ว รอบต่อไปกลับมาดึงใบพวกนี้ */
export const NO_RESUME_SUFFIX = 'ไม่มีเรซูเม่ในเว็บ';
const SKIP_NOTE = {
  file: `ส่งไฟล์ประวัติมา ${NO_RESUME_SUFFIX}`,
  email: `ส่งอีเมลมา ${NO_RESUME_SUFFIX}`,
  easy_apply: `สมัครด่วนแบบสั้น ${NO_RESUME_SUFFIX}`,
  other: NO_RESUME_SUFFIX,
};
const NO_FILE_NOTE = 'ไม่มีไฟล์เรซูเม่แนบ (PDF, Word หรือรูป)';

/**
 * รอบล่าสุดที่ถึงเวลาแล้ว (เวลาไทย) → Date ของเวลาเริ่มรอบนั้น
 * เช่น 12:00 → วันนี้ 08:00 · 07:00 → เมื่อวาน 17:00 — เครื่องดับตอนถึงเวลา เปิดกลับมาก็ดึงทันที
 */
export function latestInboxSlot(now = new Date(), hours = APPLICANT_INBOX_HOURS) {
  const bkk = new Date(now.getTime() + 7 * 3600_000); // นาฬิกาไทยในช่อง UTC
  const sorted = [...hours].sort((a, b) => a - b);
  const h = bkk.getUTCHours();
  const passed = sorted.filter((x) => x <= h);
  const day = Date.UTC(bkk.getUTCFullYear(), bkk.getUTCMonth(), bkk.getUTCDate());
  const slotHour = passed.length ? passed[passed.length - 1] : sorted[sorted.length - 1];
  const dayStart = passed.length ? day : day - 86_400_000;
  return new Date(dayStart + slotHour * 3600_000 - 7 * 3600_000);
}

/** บัญชีที่ถึงรอบแล้วแต่ยังไม่มีงานดึงตั้งแต่เวลารอบ → ใส่คิว 1 งานต่อบัญชี (ใช้ในตัวรันทุกไม่กี่นาที) */
export const ENQUEUE_DUE_INBOX_SQL = `
  INSERT INTO work_queue (type, module, connector_key, payload, priority)
  SELECT 'applicant_inbox', 'scraper', c.platform || ':' || c.id, jsonb_build_object('slot', $1::timestamptz), 0
    FROM connectors c
   WHERE c.platform IN ('jobbkk', 'jobthai')
     AND c.enabled AND c.deleted_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM work_queue q
        WHERE q.type = 'applicant_inbox'
          AND q.connector_key = c.platform || ':' || c.id
          AND (q.created_at >= $1::timestamptz OR q.status IN ('queued', 'running')))
  RETURNING connector_key`;

/**
 * ใบที่ดึงแล้ว (ไม่ต้องเปิดซ้ำ) · ยกเว้น failed (ลองใหม่) และ — เมื่อเว็บนี้ดึงไฟล์แนบได้แล้ว ($4) — ใบที่เคยข้ามเพราะไม่มีเรซูเม่ในเว็บ
 */
export const KNOWN_APPLICATIONS_SQL = `
  SELECT application_id FROM applicant_applications
   WHERE platform = $1 AND connector_id = $2 AND application_id = ANY($3::text[]) AND status <> 'failed'
     AND NOT ($4::boolean AND status = 'skipped' AND note LIKE '%${NO_RESUME_SUFFIX}')`;

export const SAVE_APPLICATION_SQL = `
  INSERT INTO applicant_applications
    (platform, connector_id, application_id, apply_type, external_id, position_title, applied_at, candidate_id, status, note, run_id, source_url, upload_id)
  VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), $7::timestamptz, $8, $9, $10, $11, NULLIF($12, ''), $13::uuid)
  ON CONFLICT (platform, connector_id, application_id) DO UPDATE
    SET apply_type = EXCLUDED.apply_type,
        upload_id = COALESCE(EXCLUDED.upload_id, applicant_applications.upload_id),
        source_url = COALESCE(EXCLUDED.source_url, applicant_applications.source_url),
        external_id = COALESCE(EXCLUDED.external_id, applicant_applications.external_id),
        position_title = COALESCE(EXCLUDED.position_title, applicant_applications.position_title),
        applied_at = COALESCE(EXCLUDED.applied_at, applicant_applications.applied_at),
        candidate_id = COALESCE(EXCLUDED.candidate_id, applicant_applications.candidate_id),
        status = EXCLUDED.status, note = EXCLUDED.note, run_id = EXCLUDED.run_id, fetched_at = now()`;

/** ต่อแต่ละเว็บ: ไล่รายชื่อ / เปิดใบ / ข้อมูลประกอบใบ */
export const INBOX_SOURCES = {
  jobthai: {
    list: listJobthaiApplications,
    fetchResume: (sess, row) => fetchJobthaiApplicationResume(sess, row),
    // ใบส่งไฟล์/ส่งอีเมล/ไม่ระบุชนิด → โหลดไฟล์แนบจากหน้าใบ
    fetchFiles: (sess, row) => fetchJobthaiApplicationFiles(sess, row),
    fileTypes: ['file', 'email', 'other'],
    externalId: (row) => row.resumeCode,
    sourceUrl: (row) => applicationPageUrl(row.applicationId),
    details: (row, html) => {
      const head = applicationHeader(html);
      const on = head.appliedOn || row.appliedOn;
      return { positionTitle: head.positionTitle || row.positionTitle, appliedAt: on ? `${on}T00:00:00+07:00` : null };
    },
  },
  jobbkk: {
    list: listJobbkkApplications,
    fetchResume: (sess, row, runtime) => fetchJobbkkApplicationResume(sess, row, runtime),
    externalId: (row) => row.externalId,
    sourceUrl: (row) => row.url,
    details: (row) => ({ positionTitle: row.positionTitle, appliedAt: row.appliedAt || null }),
  },
};

/** ใบนี้เปิดดูเรซูเม่ได้ไหม (ชนิดเต็ม + มีเลขเรซูเม่) */
export function hasResume(platform, row) {
  return row.applyType === 'resume' && Boolean(INBOX_SOURCES[platform]?.externalId(row));
}

/** ใบนี้ให้โหลดไฟล์แนบแทน (เว็บนี้รองรับ + ชนิดใบไม่มีเรซูเม่ในเว็บ) */
export function wantsFiles(source, row) {
  return Boolean(source?.fetchFiles) && (source.fileTypes ?? []).includes(row.applyType);
}

/**
 * ไฟล์ที่น่าจะเป็นเรซูเม่ในไฟล์แนบ: PDF ก่อน แล้ว Word (.docx) แล้วรูป · .doc เก่าและไฟล์อื่นอ่านไม่ได้ · เกิน 10 MB ไม่รับ
 * @returns {{ name: string, mime: string, content: Buffer } | null}
 */
export function pickResumeFile(files = []) {
  const rank = { pdf: 0, docx: 1, image: 2 };
  const ok = files
    .map((f, i) => ({ f, i, kind: fileKind(f.name, f.mime) }))
    .filter((x) => x.kind in rank && x.f.content?.length > 0 && x.f.content.length <= MAX_FILE_BYTES)
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.i - b.i);
  return ok[0]?.f ?? null;
}

/** ไฟล์เดียวกันเคยเข้าคิวอ่านแล้ว (คนเดิมสมัครหลายตำแหน่งด้วยไฟล์เดิม) = ใช้แถวเดิม ไม่อ่านซ้ำ */
export const FIND_UPLOAD_BY_SHA_SQL = `
  SELECT id FROM resume_uploads WHERE sha256 = $1 AND status <> 'failed' ORDER BY created_at DESC LIMIT 1`;

export const INSERT_UPLOAD_SQL = `
  INSERT INTO resume_uploads (batch_id, uploaded_by, uploaded_by_name, file_name, mime, byte_size, sha256, content)
  VALUES ($1, 'applicant_inbox', $2, $3, $4, $5, $6, $7) RETURNING id`;

/** ส่งรอบให้เครื่องอ่านไฟล์ (งาน resume_upload เดิม — AI ของบริษัทแยกชื่อ เบอร์ อีเมล) · คนละล็อกกับบัญชีเว็บหางาน */
export const ENQUEUE_UPLOAD_BATCH_SQL = `
  INSERT INTO work_queue (type, module, connector_key, ref_id, payload)
  SELECT 'resume_upload', 'scraper', 'upload:' || $1::text, $1::text, '{}'::jsonb
   WHERE NOT EXISTS (
     SELECT 1 FROM work_queue w WHERE w.ref_id = $1::text AND w.type = 'resume_upload' AND w.status IN ('queued', 'running'))`;

async function ensureTable(withTransaction) {
  await withTransaction(async (client) => {
    // ฐานใช้ร่วมกับระบบอื่น: สร้าง/เพิ่มคอลัมน์ห้ามรอล็อกนาน (lessons 24 พ.ย. 2569)
    await client.query(`SET LOCAL lock_timeout = '3s'`);
    await client.query(APPLICANT_INBOX_DDL);
    await client.query(RESUME_UPLOADS_DDL);
  });
}

/**
 * @param {object} connector  แถว connectors (getConnector) — platform jobbkk | jobthai
 * @param {object} deps { query, withTransaction, provider, runtime, startRun, finishRun, touchRun, saveConnectorSession,
 *                        upsertCandidate, upsertSource, saveAsset, markCandidateNameHidden, maxOpen?, source? }
 */
export async function pullApplicantInbox(connector, deps) {
  const { query, withTransaction, provider, runtime = {} } = deps;
  const platform = connector.platform;
  const source = deps.source ?? INBOX_SOURCES[platform];
  if (!source) throw new Error(`ดึงใบสมัครรองรับเฉพาะ JobBKK/JobThai (ได้ ${platform})`);
  const maxOpen = deps.maxOpen ?? APPLICANT_INBOX_MAX_OPEN;

  await ensureTable(withTransaction);
  const result = { total: 0, listed: 0, opened: 0, saved: 0, new_candidates: 0, uploaded: 0, skipped: 0, failed: 0, left_for_next_run: 0 };
  let uploadBatchId = null; // ไฟล์แนบรอบนี้เข้าคิวอ่านเป็นรอบอัปโหลดเดียวกัน
  const runId = await deps.startRun(connector.id, platform, { mode: 'applicant_inbox' });
  const limiter = new RateLimiter({ minMs: runtime.delayMin, maxMs: runtime.delayMax });
  let sess = null;
  let status = 'success';
  let error = null;

  const saveRow = (row, fields) => query(SAVE_APPLICATION_SQL, [
    platform, connector.id, row.applicationId, row.applyType, source.externalId(row) || '',
    fields.positionTitle || row.positionTitle || '', fields.appliedAt || null,
    fields.candidateId || null, fields.status, fields.note || null, runId, source.sourceUrl(row) || '', fields.uploadId || null,
  ]);

  /** ใบส่งไฟล์/ส่งอีเมล: โหลดไฟล์แนบ → เลือกไฟล์เรซูเม่ → เข้าคิวอ่านเรซูเม่ที่อัปโหลด (หรือใช้แถวเดิมถ้าไฟล์เดียวกันเคยเข้าแล้ว) */
  const uploadFromFiles = async (row) => {
    const fields = source.details(row, '');
    const file = pickResumeFile(await source.fetchFiles(sess, row));
    if (!file) {
      await saveRow(row, { ...fields, status: 'skipped', note: NO_FILE_NOTE });
      result.skipped += 1;
      return;
    }
    const sha = createHash('sha256').update(file.content).digest('hex');
    let uploadId = (await query(FIND_UPLOAD_BY_SHA_SQL, [sha])).rows[0]?.id ?? null;
    if (!uploadId) {
      uploadBatchId ??= randomUUID();
      const by = `ใบสมัคร ${inboxAccountLabel({ platform, department: connector.department })}`.trim();
      uploadId = (await query(INSERT_UPLOAD_SQL, [uploadBatchId, by, file.name, file.mime || null, file.content.length, sha, file.content])).rows[0].id;
    }
    await saveRow(row, { ...fields, status: 'uploaded', uploadId });
    result.uploaded += 1;
  };

  try {
    sess = await provider.getSession({
      headless: provider.headful ? false : runtime.headless,
      debug: runtime.debug,
      username: connector.username,
      password: connector.password(),
      storageState: connector.session_state ?? undefined,
      forceLogin: !connector.session_state && Boolean(connector.username),
    });
    await deps.saveConnectorSession(connector.id, await sess.dumpState());

    const listed = await source.list(sess, {
      isKnown: async (ids) => {
        const { rows } = await query(KNOWN_APPLICATIONS_SQL, [platform, connector.id, ids.map(String), Boolean(source.fetchFiles)]);
        return new Set(rows.map((r) => String(r.application_id)));
      },
      onPage: () => deps.touchRun(runId).catch(() => {}),
    });
    result.total = listed.total;
    result.listed = listed.rows.length;
    console.log(`  [${connector.label}] ใบสมัครทั้งหมด ${listed.total} · ใบใหม่ ${listed.rows.length} (อ่าน ${listed.pages} หน้า)`);

    let failedInRow = 0;
    for (const row of listed.rows) {
      const byFiles = !hasResume(platform, row) && wantsFiles(source, row);
      if (!hasResume(platform, row) && !byFiles) {
        await saveRow(row, { status: 'skipped', note: SKIP_NOTE[row.applyType] || SKIP_NOTE.other, appliedAt: source.details(row, '').appliedAt });
        result.skipped += 1;
        continue;
      }
      if (result.opened >= maxOpen) {
        result.left_for_next_run += 1;
        continue;
      }
      await limiter.wait();
      await deps.touchRun(runId).catch(() => {});
      if (byFiles) {
        try {
          result.opened += 1;
          await uploadFromFiles(row);
          failedInRow = 0;
        } catch (e) {
          if (e.fatal || e.needsRelogin) throw e;
          result.failed += 1;
          failedInRow += 1;
          await saveRow(row, { status: 'failed', note: `โหลดไฟล์แนบไม่ได้: ${String(e.message).slice(0, 280)}`, appliedAt: source.details(row, '').appliedAt }).catch(() => {});
          console.warn(`  ใบสมัคร ${row.applicationId}: โหลดไฟล์แนบไม่ได้ — ${e.message}`);
          if (failedInRow >= 5) throw new Error(`โหลดไฟล์แนบไม่ได้ติดกัน ${failedInRow} ใบ หยุดรอบนี้ (ล่าสุด: ${e.message})`);
        }
        continue;
      }
      try {
        const html = await source.fetchResume(sess, row, runtime);
        result.opened += 1;
        const url = source.sourceUrl(row);
        let parsed = provider.parseResumeHtml(html, { sourceUrl: url, index: result.opened });
        if (provider.finalizeCandidateRecord) parsed = provider.finalizeCandidateRecord(parsed);
        const fields = source.details(row, html);
        const gaps = taskEntryGaps(parsed);
        if (gaps.length) {
          const note = gaps.map((g) => (g === 'name' ? 'ไม่มีชื่อ-นามสกุล' : 'ไม่มีเบอร์และอีเมล')).join(' และ ');
          await saveRow(row, { ...fields, status: 'skipped', note });
          result.skipped += 1;
          failedInRow = 0;
          continue;
        }
        let assets = [];
        if (provider.collectAssetsForDb) {
          assets = await provider.collectAssetsForDb(sess.request, parsed, { profileOnly: false }).catch((e) => {
            console.warn(`  ใบสมัคร ${row.applicationId}: โหลดรูป/ไฟล์แนบไม่ได้ — ${e.message}`);
            return [];
          });
        }
        const externalId = source.externalId(row);
        const cand = await withTransaction(async (client) => {
          const c = await deps.upsertCandidate(client, parsed, { platform, externalId });
          if (parsed.name_hidden) await deps.markCandidateNameHidden(client, c.id);
          const sourceId = await deps.upsertSource(client, c.id, {
            platform,
            connectorId: connector.id,
            externalId,
            sourceUrl: url,
            runId,
            parseStatus: resumeContactGaps(parsed).length ? 'partial' : 'success',
            rawText: parsed.raw_text,
            searchRank: null,
          });
          for (const a of assets) {
            if (a.sha256) await deps.saveAsset(client, c.id, sourceId, a);
          }
          await client.query(SAVE_APPLICATION_SQL, [
            platform, connector.id, row.applicationId, row.applyType, externalId,
            fields.positionTitle || '', fields.appliedAt || null, c.id, 'saved', null, runId, url, null,
          ]);
          return c;
        });
        result.saved += 1;
        if (cand.isNew) result.new_candidates += 1;
        failedInRow = 0;
        console.log(`  [${result.opened}] ${parsed.name || '(ไม่มีชื่อ)'} · ${fields.positionTitle || '-'} ${cand.isNew ? 'ใหม่' : 'มีอยู่แล้ว'}`);
      } catch (e) {
        if (e.fatal || e.needsRelogin) throw e;
        result.failed += 1;
        failedInRow += 1;
        await saveRow(row, { status: 'failed', note: String(e.message).slice(0, 300), appliedAt: source.details(row, '').appliedAt }).catch(() => {});
        console.warn(`  ใบสมัคร ${row.applicationId}: เปิดไม่ได้ — ${e.message}`);
        if (failedInRow >= 5) throw new Error(`เปิดใบสมัครไม่ได้ติดกัน ${failedInRow} ใบ หยุดรอบนี้ (ล่าสุด: ${e.message})`);
      }
    }
    if (result.left_for_next_run) status = 'partial';
  } catch (e) {
    status = 'failed';
    error = e.message;
    throw e;
  } finally {
    await deps.finishRun(runId, {
      status,
      requested: result.listed,
      found: result.total,
      newCount: result.new_candidates,
      updatedCount: Math.max(0, result.saved - result.new_candidates),
      failed: result.failed,
      error,
      opened: 0, // ใบสมัครไม่กินโควต้าเปิดโปรไฟล์ต่อวัน
      reasonCounts: {
        applicant_inbox_opened: result.opened,
        applicant_inbox_saved: result.saved,
        applicant_inbox_skipped: result.skipped,
        applicant_inbox_failed: result.failed,
        applicant_inbox_uploaded: result.uploaded,
      },
    }).catch((e) => console.warn(`  บันทึกรอบดึงใบสมัครไม่ได้: ${e.message}`));
    // ไฟล์ที่เก็บแล้ว ต้องได้อ่านแม้รอบนี้ล้มกลางทาง
    if (uploadBatchId) {
      await query(ENQUEUE_UPLOAD_BATCH_SQL, [uploadBatchId])
        .then(() => console.log(`  [${connector.label}] ไฟล์แนบ ${result.uploaded} ใบ ส่งให้เครื่องอ่านไฟล์แล้ว (รอบ ${uploadBatchId})`))
        .catch((e) => console.warn(`  ส่งไฟล์แนบให้เครื่องอ่านไม่ได้: ${e.message}`));
    }
    if (sess?.context && provider.logout) await provider.logout(sess.context, { debug: runtime.debug }).catch(() => {});
    await sess?.browser?.close().catch(() => {});
  }
  return result;
}
