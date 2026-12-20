import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (url: string) => readFileSync(new URL(url, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const page = read('../../website/src/pages/teams.astro');
const form = (page.match(/<form id="pilot"[\s\S]*?<\/form>/) ?? [''])[0];
const input = (name: string) => (form.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`)) ?? [''])[0];

describe('/teams pilot form', () => {
  it('keeps the prefill script byte for byte', () => {
    const block = (page.match(/^ {2}<script>\n[\s\S]*?\n {2}<\/script>\n/m) ?? [''])[0];
    expect(block).toBe(read('../fixtures/teams-prefill.txt'));
  });

  it('keeps the id, method and action the checkout Worker expects', () => {
    expect(form).toContain('<form id="pilot" method="post" action={enterprise.pilotUrl}>');
  });

  it('keeps the field names and limits', () => {
    expect(input('email')).toContain('maxlength="254"');
    expect(input('company')).toContain('maxlength="256"');
    const seats = input('seats');
    for (const attr of ['min="1"', 'max="50"', 'value="20"']) expect(seats).toContain(attr);
    expect(input('terms')).toContain('type="checkbox"');
  });

  it('keeps the terms link and the Turnstile div', () => {
    expect(form).toContain('<a href={enterprise.pilotTermsUrl} target="_blank" rel="noopener noreferrer">pilot terms');
    expect(form).toContain(
      '<div class="cf-turnstile" data-sitekey={enterprise.turnstileSiteKey} data-theme="dark"></div>',
    );
  });

  it('keeps the heading the prefill focuses', () => {
    expect(page).toContain('id="h-measure" tabindex="-1"');
  });
});
