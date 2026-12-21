'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

const ITEMS = [
  { href: '/settings/connectors', label: 'บัญชีที่ใช้งาน', detail: 'JobBKK, JobThai และ Facebook' },
  { href: '/settings/posting', label: 'กลุ่มโพสต์', detail: 'คลังกลุ่ม Facebook แยกราชการ/เอกชน และจังหวัด' },
  { href: '/settings/pages', label: 'เพจ Facebook', detail: 'รายชื่อเพจบริษัท ให้ Jarvis เลือกตอนสร้างลิงก์' },
  { href: '/settings/quota', label: 'โควต้าการใช้งาน', detail: 'จำนวนค้นหาต่อเว็บไซต์ และจำนวนโพสต์ต่อบัญชี Facebook' },
  { href: '/settings/trends', label: 'กระแสที่น่าสนใจ', detail: 'หัวข้อหรือมุกที่อยากให้ประกาศนำไปใช้' },
  { href: '/settings/resume-templates', label: 'แบบฟอร์มเรซูเม่', detail: 'หน้าตา PDF เรซูเม่ โลโก้ ลายน้ำ ฟอนต์ สี' },
  { href: '/settings/ai', label: 'AI', detail: 'กุญแจ DeepSeek ใช้แทนเซิร์ฟเวอร์ AI บริษัทเมื่อไม่ตอบ' },
];

export function SettingsNav() {
  const pathname = usePathname();
  const active = ITEMS.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`))?.href ?? '';

  return (
    <Tabs value={active}>
      <TabsList aria-label="เมนูตั้งค่า">
        {ITEMS.map((item) => (
          <TabsTrigger key={item.href} value={item.href} asChild>
            <Link href={item.href} title={item.detail}>{item.label}</Link>
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
