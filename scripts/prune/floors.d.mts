export interface FloorRow {
  metric: string;
  pct: number;
  floor: number;
  ok: boolean;
}

export function checkFloors(
  summary: { total?: Record<string, { pct?: number }> },
  thresholds: Record<string, number> | undefined,
): FloorRow[];
