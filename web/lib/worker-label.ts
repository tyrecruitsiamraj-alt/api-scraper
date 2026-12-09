// ชื่อเครื่องบนจอตามงานที่ทำ (เจ้าของขอ 9 ธ.ค. 2569) · ชื่อจริงในระบบคงเดิม เพราะคิวงานผูกกับชื่อนั้น
// scraper-N หรือ <เครื่อง>-scraper-N = ตัวค้นผู้สมัคร N · เครื่องโพสต์ = ตัวโพสต์ Facebook
export function workerLabel(name: string, kind?: string): string {
  const scraper = /scraper-(\d+)$/i.exec(name);
  if (scraper) return `ตัวค้นผู้สมัคร ${scraper[1]}`;
  if (kind === 'autopost') return `ตัวโพสต์ Facebook (${name})`;
  return name;
}
