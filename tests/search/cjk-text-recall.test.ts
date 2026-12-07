// Chinese, Japanese and Korean text is matched like English: the api read behind `hippo recall` owns the contract,
// the CLI rows wire it up, and the sleep pass's conflict check reads the same words.

import { describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import { remember, retrieve } from '../../src/api/index.js';
import { runCli } from '../../src/cli.js';
import { detectConflicts } from '../../src/domain/consolidate/conflicts.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { arr, both, forAll, int, map, pick } from '../_helpers/property.js';

// Each query shares no character pair with `other`, so only `fact` may come back.
const CASES = [
  { lang: 'zh', fact: '数据库连接池的大小必须设置为二十', other: '部署前必须先运行迁移脚本', query: '数据库连接池' },
  {
    lang: 'ja',
    fact: 'データベースの接続プールのサイズは二十に設定する',
    other: 'デプロイの前に移行スクリプトを実行する',
    query: '接続プール',
  },
  {
    lang: 'ko',
    fact: '데이터베이스 연결 풀 크기는 이십으로 설정해야 한다',
    other: '배포 전에 마이그레이션 스크립트를 실행한다',
    query: '연결 풀 크기',
  },
];

function apiHome() {
  const home = makeRoot('cjk-api');
  vi.stubEnv('HIPPO_HOME', home);
  return apiCtx(home);
}

const SCRIPT_WORDS: readonly { readonly join: string; readonly words: readonly string[] }[] = [
  { join: ' ', words: ['сервер', 'база', 'данных', 'ночью', 'заказы'] },
  { join: ' ', words: ['διακομιστής', 'νύχτα', 'βάση', 'δεδομένων', 'παραγγελίες'] },
  { join: ' ', words: ['الخادم', 'ليلة', 'قاعدة', 'البيانات', 'الطلبات'] },
  { join: ' ', words: ['השרת', 'בלילה', 'מסד', 'הנתונים', 'הזמנות'] },
  { join: ' ', words: ['सर्वर', 'रात', 'डेटाबेस', 'ऑर्डर', 'चालू'] },
  { join: ' ', words: ['café', 'naïve', 'façade', 'über', 'señor'] },
  { join: '', words: ['数据库', '连接池', '部署', '迁移脚本', '服务器'] },
  { join: '', words: ['データベース', '接続', 'プール', 'サイズ', '設定'] },
  { join: ' ', words: ['데이터베이스', '연결', '크기는', '설정', '배포'] },
];
const ENGLISH_OTHERS = ['the deploy runs at noon', 'postgres vacuum runs every night', 'the cache warms on boot'];

describe('words of any script, through the api', () => {
  it('one word of a memory in any script finds that memory and no English one', async () => {
    const memory = map(
      both(pick(SCRIPT_WORDS), both(arr(int(0, 4), 1, 4), both(int(0, 3), pick(ENGLISH_OTHERS)))),
      ([{ join, words }, [picks, [at, other]]]) => {
        const chosen = picks.map((i) => words[i]!);
        return { fact: chosen.join(join), query: chosen[at % chosen.length]!, other };
      },
    );
    await forAll(0x3603, 10, memory, async ({ fact, query, other }) => {
      const ctx = apiHome();
      await remember(ctx, { content: fact });
      await remember(ctx, { content: other });
      const { results } = await retrieve(ctx, { query, window: { limit: 5 } });
      expect(results.map((r) => r.content)).toEqual([fact]);
    });
  });
});

/** `hippo <args>` run in this process from `cwd`; a non-zero exit fails the test. */
async function hippo(cwd: string, ...args: string[]): Promise<string> {
  const saved = process.cwd();
  process.chdir(cwd);
  try {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args]));
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  } finally {
    process.chdir(saved);
  }
}

describe('CJK remember then recall, through the CLI', () => {
  it.each(CASES)('$lang: hippo recall prints the memory holding the words', async ({ fact, other, query }) => {
    const home = makeRoot('cjk-cli', { init: false });
    vi.stubEnv('HIPPO_HOME', join(home, 'global-hippo'));
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    await hippo(home, 'init', '--no-hooks', '--no-schedule', '--no-learn');
    await hippo(home, 'remember', fact);
    await hippo(home, 'remember', other);
    const out = await hippo(home, 'recall', query);
    expect(out).toContain(fact);
    expect(out).not.toContain(other);
  });
});

describe('CJK conflicts', () => {
  it('two memories that disagree about the same Chinese words are a conflict', async () => {
    const now = new Date('2026-10-01T00:00:00.000Z');
    const rows = ['always 启用数据库连接池', 'never 启用数据库连接池'].map((text, k) => ({
      ...createMemory(text, {}),
      id: `c${k}`,
      created: now.toISOString(),
      lastRetrieved: now.toISOString(),
    }));
    const got = await detectConflicts(rows, now, { strength: PRODUCTION_STRENGTH });
    expect(got.map((c) => [c.memoryAId, c.memoryBId])).toEqual([['c0', 'c1']]);
  });
});
