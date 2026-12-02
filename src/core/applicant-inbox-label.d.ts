export function shortThaiDate(value: string | Date | null | undefined): string;
export function inboxAccountLabel(app: { platform?: string; department?: string | null }): string;
export function applicantApplicationLabel(app: {
  platform?: string;
  department?: string | null;
  position_title?: string | null;
  applied_at?: string | Date | null;
}): string;
