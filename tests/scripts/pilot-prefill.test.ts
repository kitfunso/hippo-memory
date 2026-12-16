import { describe, expect, it } from 'vitest';
import { parsePrefill } from '../../website/src/lib/pilot-prefill.mjs';

const none = { email: null, company: null, seats: null };

describe('/teams pilot prefill fragment', () => {
  it.each([
    ['a raw + in the email is a space, so it is refused', '#email=a+b@c.co', { ...none }],
    ['%2B in the email is kept', '#email=a%2Bb%40c.co', { ...none, email: 'a+b@c.co' }],
    ['%26 in the company is kept', '#company=AT%26T', { ...none, company: 'AT&T' }],
    ['%23 in the company is kept', '#company=Acme%23one', { ...none, company: 'Acme#one' }],
    ['a 300-character company is refused', `#company=${'a'.repeat(300)}`, { ...none }],
    ['a 254-character email is kept', `#email=${'a'.repeat(249)}@b.co`, { ...none, email: `${'a'.repeat(249)}@b.co` }],
    ['a 255-character email is refused', `#email=${'a'.repeat(250)}@b.co`, { ...none }],
    ['a 256-character company is kept', `#company=${'a'.repeat(256)}`, { ...none, company: 'a'.repeat(256) }],
    ['seats 050 is refused', '#seats=050', { ...none }],
    ['seats 1e1 is refused', '#seats=1e1', { ...none }],
    ['seats 0 is refused', '#seats=0', { ...none }],
    ['seats 51 is refused', '#seats=51', { ...none }],
    ['seats 20 is kept', '#seats=20', { ...none, seats: '20' }],
    ['the first of two duplicate keys wins', '#email=a%40b.co&email=c%40d.co', { ...none, email: 'a@b.co' }],
    [
      'markup in the company stays a plain value',
      '#company=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
      { ...none, company: '<script>alert(1)</script>' },
    ],
    ['an empty hash gives nothing', '', { ...none }],
    [
      'a leading # is dropped',
      '#email=a%40b.co&company=Acme&seats=20',
      { email: 'a@b.co', company: 'Acme', seats: '20' },
    ],
    ['a hash with nothing valid gives nothing', '#email=nope&company=%20&seats=abc', { ...none }],
    [
      '&amp; between keys, as HTML-to-text tools copy it, still splits the keys',
      '#email=a%40b.co&amp;company=Acme%20Robotics&amp;seats=12',
      { email: 'a@b.co', company: 'Acme Robotics', seats: '12' },
    ],
  ])('%s', (_, hash, expected) => {
    expect(parsePrefill(hash)).toEqual(expected);
  });
});
