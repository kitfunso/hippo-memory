export interface SqlToken {
  type: 'word' | 'name' | 'string' | 'number' | 'param' | 'op';
  text: string;
  upper: string;
  start: number;
  end: number;
  match?: number;
}

export interface SqlVariant {
  op: string;
  clause: string;
  sql: string;
}

export function tokenize(sql: string): SqlToken[];
export function sqlVariants(sql: string): SqlVariant[];
