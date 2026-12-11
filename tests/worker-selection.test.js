import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scraperSlotLockName,
  scraperSlotName,
  scraperSlotPrefix,
  scrapeQueuePin,
  selectPreferredScrapeWorker,
} from '../src/core/worker-selection.js';
import fs from 'node:fs';

const workers = [
  { name: 'scraper-1', meta: { machine_name: 'SONB-RM009' } },
  { name: 'scraper-2', meta: { machine_name: 'SONB-RM009' } },
];

test('เลือก slot ที่ออนไลน์ได้เมื่อ Web pin ด้วยชื่อเครื่องหลัก', () => {
  assert.equal(selectPreferredScrapeWorker(workers, 'SONB-RM009'), 'scraper-1');
});

test('ยังรองรับการ pin ด้วยชื่อ slot โดยตรง', () => {
  assert.equal(selectPreferredScrapeWorker(workers, 'scraper-2'), 'scraper-2');
});

test('ไม่ส่งงานเมื่อชื่อเครื่องที่ pin ไม่มี Worker ออนไลน์', () => {
  assert.equal(selectPreferredScrapeWorker(workers, 'OTHER-MACHINE'), null);
});

test('ไม่มี pin แล้วเลือก worker แรกที่พร้อม', () => {
  assert.equal(selectPreferredScrapeWorker(workers, ''), 'scraper-1');
});

// ชื่อ slot ต่อเครื่อง: เครื่องที่สองต้องไม่ทับ scraper-1/2 ของ RM009
const rm009Slots = [
  { name: 'scraper-1', machine_name: 'SONB-RM009' },
  { name: 'scraper-2', machine_name: 'SONB-RM009' },
];

test('RM009 ที่ถือชื่อ scraper-1/2 อยู่แล้วใช้ชื่อเดิมต่อ', () => {
  assert.equal(scraperSlotPrefix({ hostname: 'SONB-RM009', slots: rm009Slots }), '');
  assert.equal(scraperSlotName('', 1), 'scraper-1');
});

test('iMac เครื่องที่สองเติมชื่อเครื่องนำหน้า และตัด .local ออก', () => {
  const prefix = scraperSlotPrefix({ hostname: 'SO-iMac.local', slots: rm009Slots });
  assert.equal(prefix, 'SO-iMac');
  assert.equal(scraperSlotName(prefix, 2), 'SO-iMac-scraper-2');
});

test('ชื่อเครื่องเทียบแบบไม่สนตัวพิมพ์เล็กใหญ่', () => {
  assert.equal(scraperSlotPrefix({ hostname: 'sonb-rm009', slots: rm009Slots }), '');
});

test('ยังไม่มีเครื่องไหนใช้ชื่อ scraper-N ใช้ชื่อเดิมได้', () => {
  assert.equal(scraperSlotPrefix({ hostname: 'SO-iMac.local', slots: [] }), '');
  assert.equal(
    scraperSlotPrefix({ hostname: 'SO-iMac.local', slots: [{ name: 'mac-scraper-1', machine_name: 'Other' }] }),
    '',
  );
});

test('ตั้ง SCRAPER_SLOT_PREFIX เองแล้วใช้ค่านั้น', () => {
  assert.equal(scraperSlotPrefix({ hostname: 'SONB-RM009', slots: rm009Slots, explicit: 'imac' }), 'imac');
});

test('slot ที่มีชื่อเครื่องนำหน้ายังเลือกด้วยชื่อเครื่องได้ ไม่ปนกับ RM009', () => {
  const both = [
    ...workers,
    { name: 'SO-iMac-scraper-1', meta: { machine_name: 'SO-iMac.local' } },
  ];
  assert.equal(selectPreferredScrapeWorker(both, 'SO-iMac.local'), 'SO-iMac-scraper-1');
  assert.equal(selectPreferredScrapeWorker(both, 'SONB-RM009'), 'scraper-1');
});

test('ชื่อไฟล์ lock ตัดอักขระพิเศษเหมือน runner', () => {
  assert.equal(scraperSlotLockName('iMac ของ So-scraper-1'), 'iMac-So-scraper-1');
  assert.equal(scraperSlotLockName(''), 'standalone');
});

// 11 ธ.ค. 2569: ทุกใบผูก scraper-1 ใบ JobThai รอใบ JobBKK ทั้งที่คนละบัญชี ขณะ scraper-2/3 ว่าง
test('ใบค้นที่ไม่ได้เลือกเครื่อง เข้าคิวแบบไม่ผูกตัวค้น ตัวไหนว่างก็รับได้', () => {
  assert.deepEqual(scrapeQueuePin(workers, ''), { ready: true, pin: null });
});

test('เลือกชื่อเครื่อง = ผูกชื่อเครื่อง ทุก slot ของเครื่องนั้นรับได้ ไม่ใช่ slot แรก', () => {
  assert.deepEqual(scrapeQueuePin(workers, 'sonb-rm009'), { ready: true, pin: 'SONB-RM009' });
});

test('เลือกชื่อ slot = ผูก slot นั้นตามที่เลือก', () => {
  assert.deepEqual(scrapeQueuePin(workers, 'scraper-2'), { ready: true, pin: 'scraper-2' });
});

test('ไม่มีตัวค้นออนไลน์ หรือเครื่องที่เลือกไม่ออนไลน์ = ยังไม่ส่งเข้าคิว', () => {
  assert.equal(scrapeQueuePin([], '').ready, false);
  assert.equal(scrapeQueuePin(workers, 'OTHER-MACHINE').ready, false);
});

test('เว็บส่งใบค้นเข้าคิวด้วย scrapeQueuePin และไม่ทิ้งคิวเดิมตอนปลดผูก', () => {
  const src = fs.readFileSync(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function enqueueScrapeForTask'));
  const body = fn.slice(0, fn.indexOf('\nexport ', 10));
  assert.match(body, /scrapeQueuePin\(readyWorkers, configuredWorker\)/);
  assert.doesNotMatch(body, /selectPreferredScrapeWorker\(readyWorkers, ''\)/);
  assert.match(body, /\$2::text IS NOT NULL/);
});
