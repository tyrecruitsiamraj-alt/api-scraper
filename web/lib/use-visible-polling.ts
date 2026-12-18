'use client';

import { useEffect, useRef } from 'react';

/** รอบถามสถานะของหน้าเว็บ — ไม่ถี่กว่านี้ (เปิดค้าง 1 แท็บ = 5,760 ครั้ง/วัน · เดิม 4 วิ = 21,600 ครั้ง/วัน) */
export const POLL_MS = 15_000;

/**
 * เรียก fn ทุก ms มิลลิวินาที เฉพาะตอนแท็บเปิดอยู่บนจอ
 * ซ่อนแท็บ/ย่อหน้าต่าง = ไม่ถาม · กลับมาที่แท็บ = ถามทันทีหนึ่งครั้ง
 * (Vercel ปิดทั้งทีมเพราะคำขอถี่ตลอด 24 ชม. เมื่อ 6 พ.ย. 2569)
 */
export function useVisiblePolling(fn: () => void, ms: number = POLL_MS, enabled = true) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      if (document.hidden) return;
      fnRef.current();
    };
    run();
    const iv = setInterval(run, ms);
    document.addEventListener('visibilitychange', run);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', run);
    };
  }, [ms, enabled]);
}
