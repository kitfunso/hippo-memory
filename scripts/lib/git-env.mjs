import { execFileSync } from 'node:child_process';

let localNames;

export function gitEnv(env = process.env) {
  localNames ??= new Set(
    execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean),
  );
  return Object.fromEntries(Object.entries(env).filter(([key]) => !localNames.has(key.toUpperCase())));
}
