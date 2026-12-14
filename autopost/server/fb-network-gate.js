/**
 * เน็ตเข้า Facebook ไม่ได้ = พักงาน Facebook ทั้งเครื่อง แล้วลองใหม่ทุก 30 นาที · กลับมาเข้าได้เมื่อไรทำต่อทันที
 *
 * 14 ธ.ค. 2569: งาน Facebook 14 วัน ช่วง 19:00–07:59 และวันหยุดล้มทุกงานด้วย ERR_CERT_AUTHORITY_INVALID
 * (เน็ตของเครื่อง RM009 ดักใบรับรอง) ระบบหยิบงานไปล้มทีละงานจนหมดคิว · เก็บคอมเมนต์ไม่ได้ตั้งแต่ศุกร์ 11 ธ.ค. 19:09
 * เจ้าของ: "ไม่ต้องจำกัดหรอก มันล่มตอนไหน ถ้ากลับมาออนไลน์ก็ทำตอนนั้นแหละ" → ไม่ล็อกเวลางาน ดูจากผลจริงอย่างเดียว
 *
 * งาน Facebook (โพสต์/อุ่นเครื่อง/เช็กกลุ่ม/ทดสอบบัญชี/เก็บคอมเมนต์) ที่จบล่าสุดภายใน 30 นาทีล้มเพราะเน็ต
 * → ตัวหยิบงานไม่ปล่อยงานใหม่ งานที่เหลือรออยู่ในคิว ครบ 30 นาทีปล่อยไปลอง ผ่าน = ทำต่อทั้งคิว
 *
 * CJS ไม่มี dependency — เทสต์ได้ด้วย node --test
 */
const { NETWORK_ERROR_PG } = require('./network-error');

const FB_NETWORK_PAUSE_MINUTES = 30;

if (NETWORK_ERROR_PG.includes("'")) throw new Error('NETWORK_ERROR_PG มี quote ใส่ใน SQL ตรง ๆ ไม่ได้');

/** เงื่อนไข SQL ที่ตัวหยิบงาน Facebook ทุกตัวต้องใส่: งานที่จบล่าสุดใน 30 นาทีไม่ได้ล้มเพราะเน็ต */
function fbNetworkClearSql() {
  return `COALESCE((
       SELECT (x.status = 'failed' AND COALESCE(x.error, '') ~ '${NETWORK_ERROR_PG}')
         FROM (
           SELECT finished_at, status, error FROM post_run_queue
            WHERE finished_at > NOW() - INTERVAL '${FB_NETWORK_PAUSE_MINUTES} minutes'
           UNION ALL
           SELECT finished_at, status, error FROM collect_run_queue
            WHERE finished_at > NOW() - INTERVAL '${FB_NETWORK_PAUSE_MINUTES} minutes'
         ) x
        ORDER BY x.finished_at DESC
        LIMIT 1
     ), false) = false`;
}

module.exports = { FB_NETWORK_PAUSE_MINUTES, fbNetworkClearSql };
