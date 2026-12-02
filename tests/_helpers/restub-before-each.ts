import { beforeAll, beforeEach, vi } from 'vitest';

export function restubBeforeEach(...names: readonly string[]): void {
  let held: ReadonlyArray<readonly [string, string | undefined]> = [];
  beforeAll(() => {
    held = names.map((name) => [name, process.env[name]] as const);
  });
  beforeEach(() => {
    for (const [name, value] of held) vi.stubEnv(name, value);
  });
}
