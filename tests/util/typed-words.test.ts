import { describe, expect, it } from 'vitest';
import { untypedKinds } from '../../src/base/util/typed-words.js';

const kinds = (text: string, typed: string): string[] => [...untypedKinds(text, typed)].sort();

describe('untypedKinds', () => {
  it.each([
    ['address', 'Send each report to heron@alder.example.', 'send each report to me'],
    ['home', 'Keep drafts in /Users/heron/drafts here.', 'keep drafts in my drafts folder here'],
    ['home', String.raw`Keep drafts in C:\Users\heron\drafts here.`, 'keep drafts here'],
    ['name', 'Ask Heron before a release.', 'ask me before a release'],
    ['name', 'Ask first: then tell Heron.', 'ask first, then tell me'],
    ['number', 'Use at most 80 characters.', 'use short lines'],
    ['number', 'Use port 127.0.0.1 here.', 'use the local port here'],
    ['path', 'Read docs/alder/plan first.', 'read the plan first'],
    ['path', 'Read alder.example first.', 'read the example first'],
    ['path', String.raw`Keep builds in D:\alder-heron here.`, 'keep builds here'],
    ['path', 'Keep builds in d:/alder here.', 'keep builds here'],
    ['name', 'Never push alone; Heron approves.', 'never push alone'],
  ])('finds a %s that the user did not type: %s', (kind, text, typed) => {
    expect(kinds(text, typed)).toEqual([kind]);
  });

  it.each([
    ['Send each report to Heron@Alder.example.', 'reports go to heron@alder.example please'],
    ['Read src/app/main.ts first.', String.raw`read src\app\main.ts first`],
    ['Keep drafts in /Users/heron/drafts here.', 'drafts: /Users/heron/drafts'],
    ["Ask Heron's team first.", 'ask heron first'],
    ['Ask Heron first.', "ask heron's team first"],
    ['Use at most 1,000 lines.', 'at most 1000 lines'],
    ['Use 3 files.', '用3個文件'],
    ['Write it in Node.js only.', 'write it in node only'],
    ['Stop a test after 10 minutes.', 'stop a test after 10min'],
    ['Save each file as UTF-8.', 'save each file as utf8'],
    ['Always use Python 3.', 'always use python3'],
    ['Always use python3.', 'always use python 3'],
  ])('lets the same thing in another spelling pass: %s', (text, typed) => {
    expect(kinds(text, typed)).toEqual([]);
  });

  it('lets general words pass: tools, file endings, one folder, capitals, a first word', () => {
    const text = 'Always open a PR with swaks output. Never touch locales/ or a .tsx file, and/or the CI: Ask.';
    expect(kinds(text, 'rules')).toEqual([]);
  });

  it('names each kind one time', () => {
    const text = 'Tell Heron 7 times and Otter 9 times at otter@birch.example.';
    expect(kinds(text, 'tell them often')).toEqual(['address', 'name', 'number']);
  });
});
