export declare function pageIdFromInput(value: unknown): string | null;
export declare function fbPageInput(
  input: { page: unknown; name: unknown; departments: unknown },
  units: readonly string[],
): { pageId: string; name: string; departments: string[]; error?: undefined } | { error: string; pageId?: undefined; name?: undefined; departments?: undefined };
export declare function fbPageDepartments(
  values: unknown,
  units: readonly string[],
): { departments: string[]; error?: undefined } | { error: string; departments?: undefined };
