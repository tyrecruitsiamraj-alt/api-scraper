export declare const NO_POSITION: string;
export declare function positionLabel(position: string | null | undefined): string;
export declare function countPositions(rows: ReadonlyArray<{ position?: string | null }>): { position: string; n: number }[];
