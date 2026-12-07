/** Joins parts at run time, so a secret-shaped fixture never sits in source as one literal. */
export function runtimeJoin(...parts: string[]): string {
  return parts.join('');
}
