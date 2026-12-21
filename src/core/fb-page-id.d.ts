export declare function pageIdFromInput(value: unknown): string | null;
export declare function fbPageInput(
  input: { page: unknown; name: unknown; department: unknown },
  units: readonly string[],
): { pageId: string; name: string; department: string; error?: undefined } | { error: string; pageId?: undefined; name?: undefined; department?: undefined };
