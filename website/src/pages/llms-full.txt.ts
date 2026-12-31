import { execFileSync } from 'node:child_process';
import type { APIRoute } from 'astro';
import { LINK, LLMS_README } from '../content/readme-parse.mjs';
import { absoluteUrl } from '../content/readme';

const readme = execFileSync('git', ['show', `${LLMS_README}:README.md`], { encoding: 'utf8', maxBuffer: 2 ** 24 });

// llmstxt.org's llms-full.txt: the README as one markdown file, its repo-relative links made absolute.
export const GET: APIRoute = () =>
  new Response(readme.replace(LINK, (_, label: string, url: string) => `[${label}](${absoluteUrl(url)})`), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
