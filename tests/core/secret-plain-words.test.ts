// A password or key written in a sentence is masked, and ordinary text about passwords is not.
import { describe, expect, it } from 'vitest';
import { detectSecret, maskEmails, redactSecretsStrict } from '../../src/base/util/secret-detect.js';
import { runtimeJoin } from '../_helpers/secret-shapes.js';

const HEX = runtimeJoin('4f9a8b7c6d5e4f3a', '2b1c0d9e8f7a6b5c');
const PW = runtimeJoin('Winter2024', 'Strong');
const SYM = runtimeJoin('Sup3r$ecret', '!Pass99');

const SECRETS: ReadonlyArray<readonly [string, string]> = [
  [`Staging uses the API key: ${HEX} for billing`, HEX],
  [`The API key is ${HEX}`, HEX],
  [`client secret: ${HEX}`, HEX],
  [`the access token is ${HEX}`, HEX],
  [`DB_PASSWORD=${SYM} in its env file`, SYM],
  [`SMTP_PASS=${SYM}`, SYM],
  [`{"password": "${PW}"}`, PW],
  [`password=${runtimeJoin('Abcdef123456', '!xyz')}`, '!xyz'],
  [`The admin password is ${PW} on the staging box`, PW],
  [`the passphrase is ${PW}.`, PW],
];

const NORMAL: readonly string[] = [
  'the password is wrong',
  'The password is PBKDF2-hashed before it is saved',
  'token budget 2000',
  'pass the key: value pair',
  'password: Optional[str] = None',
  'password = hashPassword(user1)',
  'password: process.env.DB_PASSWORD_V2',
  'DB_PASSWORD=/run/secrets/db-password',
  'Use Password::Argon2id for new hashes',
  'The API key is sha256-hashed at rest',
  'API key: see config/production2.yaml',
  'An access token is short-lived-15-minutes by default',
  'git commit 9fceb02d0ae598e95dc970b74767f19372d61af8 fixed the login bug',
  'docs at https://example.com/password/reset?user=1#Section2',
  'Das Passwort: mindestens 8 Zeichen und eine Zahl',
  'パスワード: 必須項目です',
];

describe('a secret written in plain words', () => {
  it.each(SECRETS)('is masked and flagged: %s', (text, run) => {
    expect(redactSecretsStrict(text)).not.toContain(run);
    expect(detectSecret({ content: text, tags: [] }).flagged).toBe(true);
  });

  it.each(NORMAL)('leaves ordinary text as it is: %s', (text) => {
    expect(redactSecretsStrict(text)).toBe(text);
    expect(detectSecret({ content: text, tags: [] }).flagged).toBe(false);
  });
});

describe('the email mask', () => {
  it.each([
    ['we use git@github.com:acme/api.git as the release remote', 'git@github.com:acme/api.git'],
    ['always deploy with ssh deploy@prod.example.com from the bastion', 'ssh deploy@prod.example.com'],
    ['open ssh -p 2222 deploy@prod.example.com first', 'deploy@prod.example.com'],
    ['the mirror is ssh://build@git.example.com/api.git', 'ssh://build@git.example.com/api.git'],
  ])('keeps a machine login in "%s" and still masks a person', (text, login) => {
    expect(maskEmails(`${text}; ask jane.doe@example.com`)).toBe(`${text}; ask [email]`);
    expect(maskEmails(text)).toContain(login);
  });
});
