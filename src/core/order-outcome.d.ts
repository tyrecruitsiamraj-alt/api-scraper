export type OrderOutcomeKey = 'waiting' | 'working' | 'done' | 'partial' | 'failed' | 'cancelled';
export const OUTCOMES: { key: OrderOutcomeKey; label: string }[];
export function orderOutcome(o: {
  type: 'content' | 'scraping';
  jarvis_status: string;
  run_status?: string | null;
  posted_groups?: number;
  task_status?: string | null;
  got?: number | null;
  queue_status?: string | null;
  queue_position?: number | null;
  wait_until?: string | Date | null;
  notes?: string | null;
}): { outcome: OrderOutcomeKey; stage: string };
