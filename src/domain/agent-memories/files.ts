// Text rules shared by the adapters: frontmatter and item times. The reads are
// Machine.files.
import { wallMs } from '../../base/util/deadline.js';

export interface Frontmatter {
  /** The YAML between the fences, or null when the file has none. */
  readonly yaml: string | null;
  readonly body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;

export function splitFrontmatter(raw: string): Frontmatter {
  const m = raw.match(FRONTMATTER);
  return m ? { yaml: m[1], body: m[2] } : { yaml: null, body: raw };
}

/** One top-level scalar from frontmatter YAML, quotes removed; enough for `modified`, no YAML
 * parser needed. */
export function frontmatterField(yaml: string, field: string): string | null {
  const m = yaml.match(new RegExp(`^${field}:[ \\t]*(.+?)[ \\t]*$`, 'm'));
  if (!m) return null;
  return m[1].replace(/^(['"])(.*)\1$/, '$2');
}

/** A note's `type`, at the top level of its frontmatter or under `metadata:`; null when neither. */
export function noteType(yaml: string): string | null {
  const nested = /^metadata:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m.exec(yaml)?.[1] ?? '';
  return (
    frontmatterField(yaml, 'type') ?? frontmatterField(nested.replace(/^[ \t]+/gm, ''), 'type')
  );
}

/** An item's time: the date string when it parses and is not in the future, else the fallback. */
export function itemTime(
  dateText: string | null,
  fallbackMs: number,
  nowMs: number = wallMs(),
): number {
  const parsed = dateText === null ? NaN : Date.parse(dateText);
  const t = Number.isFinite(parsed) ? parsed : fallbackMs;
  return Math.min(t, nowMs);
}
