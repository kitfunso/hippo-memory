import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planCells, planFor, runAll, validateTasks } from '../../scripts/token-eval/ab-run.mjs';
import { DESIGNS } from '../../scripts/token-eval/arms.mjs';
import { startStubUpstream } from '../../scripts/token-eval/proxy.mjs';
import { resumeRun } from '../../scripts/token-eval/resume.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const progress = { last: 'none' };
const log = (m) => fs.appendFileSync(cfg.logFile, `${m}\n`);
const stub = await startStubUpstream(`${cfg.outDir}.stub-${cfg.mode}.jsonl`);
const opts = {
  spec: validateTasks(cfg.spec, path.join(here, 'z0-checks')), arms: cfg.arms, seeds: cfg.seeds, maxPosition: cfg.maxPosition ?? Infinity, outDir: cfg.outDir, model: null, claudeBin: cfg.claudeBin, settleMs: 0, warmup: cfg.warmup === true,
  log, passEnv: cfg.passEnv, design: DESIGNS.r4, effort: 'medium', upstream: stub.url, hippoBuild: cfg.hippoBuild, limitWaitMs: cfg.limitWaitMs ?? 0, limitMaxWaits: cfg.limitMaxWaits ?? 8, pins: cfg.pins ?? null,
  venv: cfg.venv ?? null, progress, crashAt: cfg.crashAt ?? null, stateDump: cfg.stateDump ?? null, checkpointSeam: `${cfg.outDir}.checkpoints`,
};
let code = 0;
try {
  if (cfg.mode === 'run') {
    await runAll(opts);
  } else {
    const print = (line) => fs.appendFileSync(cfg.printFile, `${JSON.stringify(line)}\n`);
    Object.assign(opts, {
      evidence: cfg.evidence, captureDir: cfg.captureDir ?? null, dryRun: cfg.dryRun === true, planFor, planCells, print, backupDir: cfg.backupDir ?? `${cfg.outDir}.backups`, quietMs: cfg.quietMs ?? 0,
      checkpointDir: cfg.noCheckpoint ? null : `${cfg.outDir}.checkpoints`,
      ...(cfg.noProcessCheck ? { listProcesses: () => [] } : {}),
    });
    await resumeRun(opts);
  }
} catch (err) {
  if (cfg.mode === 'run' || opts.started) fs.writeFileSync(path.join(cfg.outDir, 'ABANDONED'), `${err.message}\nlast completed: ${progress.last}\n`);
  process.stderr.write(`${err.message}\n`);
  code = 1;
} finally {
  await stub.close();
}
process.exit(code);
