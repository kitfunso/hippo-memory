import { describe, expect, it } from 'vitest';
import { shareToGlobal } from '../../src/api/sharing.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { MemoryIdError, parseMemoryId, parseMemoryIdInput } from '../../src/base/memory/memory-id.js';
import type { Objects } from '../../src/base/ports/store.js';
import type { IndexStep } from '../../src/base/ports/store/vectors.js';
import { resolveActiveDecisionIdByMemory } from '../../src/domain/objects/decisions.js';

type ShareContext = Parameters<typeof shareToGlobal>[0];

function sharePlainString(ctx: ShareContext): ReturnType<typeof shareToGlobal> {
  // @ts-expect-error a plain string is not a MemoryId
  return shareToGlobal(ctx, 'mem_0123456789ab', { force: false });
}

function shareParsedString(ctx: ShareContext): ReturnType<typeof shareToGlobal> {
  return shareToGlobal(ctx, parseMemoryId('mem_0123456789ab'), { force: false });
}

function stageStepWithPlainString(): IndexStep<'stage'> {
  // @ts-expect-error a plain string is not a MemoryId
  return { kind: 'stage', rows: [['mem_0123456789ab', [0.1]]] };
}

function stageStepWithParsedString(): IndexStep<'stage'> {
  return { kind: 'stage', rows: [[parseMemoryId('mem_0123456789ab'), [0.1]]] };
}

function resolvePlainString(objects: Objects): Promise<number | null> {
  // @ts-expect-error a plain string is not a MemoryId
  return resolveActiveDecisionIdByMemory(objects, 'default', 'mem_0123456789ab');
}

function resolveParsedString(objects: Objects): Promise<number | null> {
  return resolveActiveDecisionIdByMemory(objects, 'default', parseMemoryId('mem_0123456789ab'));
}

describe('MemoryId', () => {
  it('refuses a plain string where a function takes a MemoryId, and accepts a parsed one', () => {
    expect(sharePlainString).toBeInstanceOf(Function);
    expect(shareParsedString).toBeInstanceOf(Function);
  });

  it('refuses a plain string in a vector index step row, a store port, and accepts a parsed one', () => {
    expect(stageStepWithPlainString().rows).toHaveLength(1);
    expect(stageStepWithParsedString().rows).toHaveLength(1);
  });

  it('refuses a plain string where a domain lookup takes a MemoryId, and accepts a parsed one', () => {
    expect(resolvePlainString).toBeInstanceOf(Function);
    expect(resolveParsedString).toBeInstanceOf(Function);
  });

  it('parseMemoryId keeps a stored id as it is and refuses an empty or blank one', () => {
    expect(parseMemoryId('mem_0123456789ab')).toBe('mem_0123456789ab');
    expect(() => parseMemoryId('')).toThrow(MemoryIdError);
    expect(() => parseMemoryId('   ')).toThrow(MemoryIdError);
  });

  it('parseMemoryIdInput answers a blank caller id as a 400 BadRequestError', () => {
    expect(parseMemoryIdInput('mem_0123456789ab')).toBe('mem_0123456789ab');
    const failure = (() => {
      try {
        parseMemoryIdInput('   ');
      } catch (err) {
        return err;
      }
      return undefined;
    })();
    expect(failure).toBeInstanceOf(BadRequestError);
    expect(failure).toMatchObject({ status: 400, message: "empty memory id: '   '" });
  });
});
