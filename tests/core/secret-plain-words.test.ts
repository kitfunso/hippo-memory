// A password or key written in a sentence is masked, and ordinary text about passwords is not.
import { describe, expect, it } from 'vitest';
import { detectSecret, maskEmails, redactSecretsStrict } from '../../src/base/util/secret-detect.js';
import { runtimeJoin } from '../_helpers/secret-shapes.js';

const HEX = runtimeJoin('4f9a8b7c6d5e4f3a', '2b1c0d9e8f7a6b5c');
const PW = runtimeJoin('Winter2024', 'Strong');
const SYM = runtimeJoin('Sup3r$ecret', '!Pass99');

const BODY = runtimeJoin('aB3dE5fG7hJ9kL1mN3', 'pQ5rS7tU9vW1xY3zA5');
const VENDOR = ['gsk_', 'xai-', 'pplx-', 're_', 'key-', 'lin_api_', 'ntn_', 'secret_', 'sbp_', 'tvly-', 'pat_'];
const SENDGRID = runtimeJoin('SG.', BODY, '.', BODY);

const SECRETS: ReadonlyArray<readonly [string, string]> = [
  ...VENDOR.map((prefix) => [`my api key: ${prefix}${BODY}`, BODY] as const),
  [`the SendGrid API key is ${SENDGRID}`, BODY],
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
  [`clone it from https://${BODY}@dev.azure.com/acme/_git/infra`, BODY],
  [`clone it from https://${BODY}${BODY}${BODY}@git.example.com/infra.git`, BODY],
];

const NORMAL: readonly string[] = [
  'DB password: 1Password, vault Engineering',
  'password: Argon2id, sessions: Redis',
  'password: OAuth2.0 only',
  'password: 使用SHA256加密后存储到数据库',
  'the access token is base64url-encoded',
  'the access key is Ctrl+Alt+Shift+F12',
  'the API key is rotated-every-90-days-by-ops',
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
  'the mirror is https://release-builder-of-team@git.example.com/api.git',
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
