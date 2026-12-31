// Common forms of a password or key in a sentence are masked, and ordinary text about passwords is not.
import { describe, expect, it } from 'vitest';
import { detectSecret, maskEmails, redactSecretsStrict, redactSecretsWide } from '../../src/base/util/secret-detect.js';
import { runtimeJoin } from '../_helpers/secret-shapes.js';

const HEX = runtimeJoin('4f9a8b7c6d5e4f3a', '2b1c0d9e8f7a6b5c');
const PW = runtimeJoin('Winter2024', 'Strong');
const SYM = runtimeJoin('Sup3r$ecret', '!Pass99');

const BODY = runtimeJoin('aB3dE5fG7hJ9kL1mN3', 'pQ5rS7tU9vW1xY3zA5');
const VENDOR = ['gsk_', 'xai-', 'pplx-', 're_', 'key-', 'lin_api_', 'ntn_', 'secret_', 'sbp_', 'tvly-', 'pat_'];
// Base64 that ends in "==", which must not read as the name of an empty setting.
const PADDED = runtimeJoin('aB3dE5fG7hJ9', 'kL1mN3pQ5r==');
const SENDGRID = runtimeJoin('SG.', BODY, '.', BODY);

const AWS_SESSION = runtimeJoin('ASIA', 'IOSFODNN7EXAMPLE');
const DIGITALOCEAN = runtimeJoin('dop_v1_', HEX, HEX);
const TELEGRAM = runtimeJoin('123456789:', 'AA', BODY.slice(0, 33));
const TWILIO = runtimeJoin('SK', HEX);
// Keys whose own shape says what they are, so they need no name beside them.
const NAMELESS_KEYS = [
  AWS_SESSION,
  DIGITALOCEAN,
  TELEGRAM,
  TWILIO,
  runtimeJoin('glsoat-', BODY.slice(0, 20)),
  runtimeJoin('hvs.', BODY, BODY, BODY),
  ...['hvs.', 'hvb.', 'hvr.'].map((prefix) => runtimeJoin(prefix, BODY.slice(0, 24))),
  runtimeJoin('xapp-', '1-A0BCDEF123-1234567890123-', HEX),
  runtimeJoin('glc_', BODY),
  runtimeJoin('NRII-', BODY.slice(0, 32)),
  runtimeJoin('CLOJARS_', BODY, BODY.slice(0, 24)),
];

const GRAFANA = runtimeJoin('glc_', BODY, 'Zq9Z');

const HORSE = runtimeJoin('correct-horse-', 'battery-42');
const STAPLE = runtimeJoin('blue-horse-', 'staple-42');
const CODE = runtimeJoin('ABCD-1234-', 'EFGH-5678');
const UUID = runtimeJoin('3f2b8c1e-9d4a-4e7b-', 'a1c6-5f0d2e8b7a49');

const SECRETS: ReadonlyArray<readonly [string, string]> = [
  [`The aws access token for the deploy job is ${AWS_SESSION} and it works`, AWS_SESSION],
  // A key shape under a secret name must not cut short what the name already hides.
  [`TOKEN=${GRAFANA}-tail9`, 'tail9'],
  [`password=${GRAFANA}!Abcd`, '!Abcd'],
  [`Authorization: Bearer ${GRAFANA}.tail9`, 'tail9'],
  [`AWS_TOKEN=${AWS_SESSION}-tail9`, 'tail9'],
  [`DIGITALOCEAN_PAT=${DIGITALOCEAN}`, DIGITALOCEAN],
  [`telegram bot api token: ${TELEGRAM}`, TELEGRAM],
  [`GET https://api.telegram.org/bot${TELEGRAM}/getMe`, TELEGRAM],
  // The run is the end of a key longer than the shortest one, so no tail may stay.
  [`the key ${runtimeJoin('NRII-', BODY, 'Zq9Z')} here`, runtimeJoin(BODY.slice(32), 'Zq9Z')],
  [`The twilio api key for the deploy job is ${TWILIO} and it works`, TWILIO],
  ...VENDOR.map((prefix) => [`my api key: ${prefix}${BODY}`, BODY] as const),
  [`the SendGrid API key is ${SENDGRID}`, BODY],
  [`Staging uses the API key: ${HEX} for billing`, HEX],
  [`The API key is ${HEX}`, HEX],
  [`client secret: ${HEX}`, HEX],
  [`the access token is ${HEX}`, HEX],
  [`DB_PASSWORD=${SYM} in its env file`, SYM],
  [`SMTP_PASS=${SYM}`, SYM],
  [`{"password": "${PW}"}`, PW],
  [`password:\n${SYM}`, SYM],
  [`password: \n\n  ${SYM}`, SYM],
  [`{"password":\n  "${SYM}"}`, SYM],
  [`DB_PASSWORD=\n${PADDED}\nDB_PORT=5432`, PADDED],
  [`{"password":\n  "${BODY}="}`, BODY],
  [`CLIENT_SECRET=\n${PADDED}\nDB_PORT=5432`, PADDED],
  [`password=${runtimeJoin('Abcdef123456', '!xyz')}`, '!xyz'],
  [`The admin password is ${PW} on the staging box`, PW],
  [`the passphrase is ${PW}.`, PW],
  [`clone it from https://${BODY}@dev.azure.com/acme/_git/infra`, BODY],
  [`clone it from https://${BODY}${BODY}${BODY}@git.example.com/infra.git`, BODY],
  ['The password is tiger42lake on the test box.', 'tiger42lake'],
  ['Staging login, password: kettle7', 'kettle7'],
  ['The password for the build server is marble19.', 'marble19'],
  ['Use walnut5stone as the password for the staging login.', 'walnut5stone'],
  ['The database password is otter7', 'otter7'],
  ['Remember this for the deploy, password: pepper99', 'pepper99'],
  ['Our wifi password is maple2024.', 'maple2024'],
  ['The admin passphrase is 8bluefish', '8bluefish'],
  ['password:kettle7', 'kettle7'],
  ['password:  kettle7', 'kettle7'],
  ['DB_PASSWORD: kettle7', 'kettle7'],
  ['**Password:** kettle7', 'kettle7'],
  ['**password** is kettle7', 'kettle7'],
  ['password is `tiger42lake`', 'tiger42lake'],
  ['password is \u201ctiger42lake\u201d', 'tiger42lake'],
  ['The password for staging and prod is tiger42lake', 'tiger42lake'],
  ['The password of the router is tiger42lake', 'tiger42lake'],
  ['The password on the test box is tiger42lake', 'tiger42lake'],
  ['The password to the vpn is: tiger42lake', 'tiger42lake'],
  ['password for the wifi: maple2024', 'maple2024'],
  ['The password is blue-horse-42.', 'blue-horse-42'],
  ['"use tiger42lake as the password"', 'tiger42lake'],
  ['Staging (walnut5stone as the password) for now', 'walnut5stone'],
  ['**Password for the staging db:** marble19', 'marble19'],
  ['__password__: kettle7', 'kettle7'],
  ['*password*: kettle7', 'kettle7'],
  ['`password`: copper88', 'copper88'],
  ['password : kettle7', 'kettle7'],
  ['PASSWORD FOR STAGING IS KETTLE7', 'KETTLE7'],
  ['*Password:* kettle71', 'kettle71'],
  ['`Password:` kettle71', 'kettle71'],
  ['*Password for the wifi:* maple2024', 'maple2024'],
  ['**The password is** marble19', 'marble19'],
  ['password for db1:kettle7', 'kettle7'],
  ['The password is marble19,kept-in-vault', 'marble19'],
  // The sentence rule must stop before a next setting, or that setting loses its name and its mask.
  [`password: kettle7,token: ${BODY}`, BODY],
  [`password: kettle7;client_secret: ${HEX}`, HEX],
  [`password: kettle7,api key: ${BODY}`, BODY],
  [`password is kettle7,client_secret is ${HEX}`, HEX],
  [`password: kettle7->token: ${BODY}`, BODY],
  ['The password is now tiger42lake', 'tiger42lake'],
  ['The password for the vpn is still tiger42lake', 'tiger42lake'],
  ['Set walnut5stone as the staging password', 'walnut5stone'],
  ['Keep walnut5stone as the postgres password.', 'walnut5stone'],
  ['Change it to walnut5stone as the password', 'walnut5stone'],
  ['Log in with password: kettle7', 'kettle7'],
  // Masked before the sentence rules, and still masked with them.
  [`DB_PASSWORD=${HORSE}`, HORSE],
  [`tool --password ${STAPLE}`, STAPLE],
  [`secret: ${HORSE}`, HORSE],
  [`TOKEN=${CODE}`, CODE],
  [`token: ${UUID}`, UUID],
  [`API_KEY=${CODE}`, CODE],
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
  'the API key is `rotated-every-90-days-by-ops`',
  'password: `process.env.DB_PASSWORD_V2`',
  '**Token:** short-lived',
  'private key: **/etc/ssl/private/server2.key**',
  'the bearer `AuthenticationMiddleware` class',
  'An access token is short-lived-15-minutes by default',
  'git commit 9fceb02d0ae598e95dc970b74767f19372d61af8 fixed the login bug',
  'docs at https://example.com/password/reset?user=1#Section2',
  'Das Passwort: mindestens 8 Zeichen und eine Zahl',
  'パスワード: 必須項目です',
  'DB_PASSWORD=\nDB_PORT=5432',
  'DB_PASSWORD=\nS3_BUCKET=my-bucket-2024',
  'DB_PASSWORD=\n#DB_PORT=5432',
  'DB_PASSWORD=\nAWS_S3_BUCKET=\nPORT=8080',
  'db.password =\ndb.s3-bucket = my-bucket-2024',
  'password:\n  username: Admin2024x',
  'password:\n  Database2: orders',
  'the mirror is https://release-builder-of-team@git.example.com/api.git',
  'docker build --secret id=mysecret2024 .',
  'gh auth login --with-token < token2024.txt',
  'tool --token --log-level-debug2',
  'createdb --no-password analytics_2024_q5',
  'tool --db-password\n\nreporting_2024_12 is the next database',
  'the API key is: see config/production2.yaml',
  'the password is: Argon2id, sessions: Redis',
  'the **password** is rotated-every-90-days',
  'ASIAPACIFICREGION01',
  'dop_v1_docs',
  '12345678:AAPL',
  'SKU0123456789',
  'glsoat-prefix',
  'hvs.example',
  'xapp-config',
  'glc_region',
  'NRII-key',
  'CLOJARS_PASSWORD',
  `the archive has the sha256 ${runtimeJoin(HEX, HEX)}`,
  'the failed run has the id 3f2b8c1e-9d4a-4e7b-a1c6-5f0d2e8b7a49',
  `the lock file says integrity sha512-${runtimeJoin(BODY, BODY, BODY.slice(0, 14))}== for this package`,
  'Read the token from the variable DEPLOY_TOKEN_123 on the build server',
  'The api key lives in AWS Secrets Manager under prod/billing/stripe-key',
  'The password is 8 characters minimum.',
  'password: 12+ characters, one symbol',
  'The password is 2FA-protected on the admin panel.',
  'Each password is SHA256-hashed before storage.',
  'password: bcrypt12 hash, never plain text',
  'The password is argon2id-hashed in the users table.',
  'password: sha512crypt in the shadow file',
  'The password is base64-encoded in the header.',
  'password: utf8mb4 column, latin1 before',
  'The password for the CI user is rotated every 90 days.',
  'The password for S3 is in vault2, ask Ops.',
  'Use SHA256 as the password hash, not MD5.',
  'Treat column2 as the password field in the CSV import.',
  'Reset password: step 2 sends the mail.',
  'password: see section 4.2 of the runbook',
  'password: required, min 8, max 64',
  'password: z.string().min(12)',
  'password: req.body.password2',
  'The password is $DB_PASS2 at runtime.',
  'The password is PBKDF2-hashed with 600000 rounds.',
  'The password is 30-days old and must change.',
  'password: 90-day rotation for service accounts',
  'The password is stored in 1Password since 2024.',
  'The password for the v2 API is HMAC-SHA256 signed.',
  'The password is case-sensitive since v1.25.',
  'Fixed password: handle utf8 input in the login form.',
  'password: 2024-03-01 was the last rotation',
  'The password is 16-bytes of random data.',
  'We use scrypt-N16384 as the password KDF.',
  'The reset password is 6-digit and expires in 10 minutes.',
  'password: minimum-8-chars',
  'Rule: never log the password for user1, log the id.',
  'The password for tenant2 is wrong in the fixture.',
  'password: hmac-sha256',
  'The password is NIST-800-63B',
  'password: MFA/2FA',
  'The password is test_login_v2',
  'password: 2-factor',
  'password: 12+chars',
  'The password is rotated-every-90-days',
  'password: 100000 rounds',
  'The password is 600,000 rounds of work',
  'password: #12345 tracks it',
  'The password is src/auth/login2.ts:41',
  'password: required|min:8',
  'The password for staging expired, the new username is deploy42.',
  'The password for billing and the username is billing2024.',
  'The password for prod moved, the host is db-prod-01 now.',
  'Reset the password on staging and check the build id is build4821.',
  'The password for staging changed because the host is db-prod-01.',
  'The password for admin login expires when the build is build4821.',
  'Use DB_PASSWORD_V2 as the password for staging.',
  'Treat column2 as the password.',
  'CI reads DB_PASS2 as the password.',
  'Check if the password is SHA256?',
  'Remember, the password is SHA256-hashed!',
  'The password is _bcrypt12_',
  'Is it true that the password is argon2id-hashed?',
  'The password is 90-days old!',
  'The password for staging changed - the host is db-prod-01.',
  'The password for staging rotated and server is db-prod-01.',
  'Update the password for user1 before the build is build4821.',
  'The user with the wrong password is deploy42.',
  'The account with the default password is admin01.',
  'The error for a wrong password is E1042x',
  'Login failed on node01 as the password for prod expired.',
  'Job failed in build42 as the password for CI was rotated.',
  'We saw errors on worker7 as the password on prod was old.',
  'No answer from worker3 as the password for the queue changed.',
  'The build broke on runner12 as the password for npm ran out.',
];

// Marks that stand around a name or a value in a chat, a Markdown file or a shell command.
const WRAPS = ['', "'", '"', '`', '*', '**', '***', '_', '__', '**`'];
const wrapped = (wrap: string, text: string): string => wrap + text + [...wrap].reverse().join('');

const NAMED: ReadonlyArray<readonly [string, string]> = [
  ['API key', HEX],
  ['api_key', BODY],
  ['access token', HEX],
  ['client secret', HEX],
  ['private key', HEX],
  ['token', BODY],
  ['password', PW],
  ['DB_PASSWORD', PW],
  ['passphrase', PW],
];
const SAID = NAMED.filter(([name]) => /key$|^access|^pass/.test(name) && name !== 'api_key');
const FLAGS: ReadonlyArray<readonly [string, string]> = [
  ['--password', PW],
  ['--db-password', SYM],
  ['--token', BODY],
  ['--auth-token', BODY],
  ['--api-key', HEX],
  ['--password', `-${PW}`],
  ['--token', `-${BODY}`],
];
const KNOWN_KEYS = [
  runtimeJoin('AKIA', 'IOSFODNN7EXAMPLE'),
  runtimeJoin('ghp_', BODY),
  runtimeJoin('github_pat_', BODY),
  runtimeJoin('xoxb-', BODY),
  runtimeJoin('AIza', BODY.slice(0, 35)),
  runtimeJoin('npm_', BODY),
  runtimeJoin('glpat-', BODY),
  runtimeJoin('aB3', '8Q~', BODY.slice(0, 33)),
  SENDGRID,
  ...NAMELESS_KEYS,
];

/** Each text that names or holds a secret in the marks `outer`, with that secret. */
function textsIn(outer: string): (readonly [string, string])[] {
  const pairs = (rows: typeof NAMED, form: (name: string, value: string) => string) =>
    rows.flatMap(([name, value]) => WRAPS.map((inner) => [form(name, wrapped(inner, value)), value] as const));
  return [
    ...pairs(NAMED, (name, value) => `${wrapped(outer, name)}: ${value}`),
    ...pairs(NAMED, (name, value) => `${wrapped(outer, `${name}:`)}\n${value}`),
    ...pairs(SAID, (name, value) => `the ${wrapped(outer, name)} is ${value}`),
    ...pairs(SAID, (name, value) => `the ${wrapped(outer, name)} is: ${value}`),
    ...FLAGS.map(([flag, value]) => [`tool ${flag} ${wrapped(outer, value)} -v`, value] as const),
    ...KNOWN_KEYS.map((value) => [`use ${wrapped(outer, value)} here`, value] as const),
  ];
}

const SHORT = runtimeJoin('x7Kd', '92mQ');
// The shape of an AWS secret key: base64 whose slashes make it look like folders.
const SLASHED = runtimeJoin('wJalrXUtn', '/K7MDENG/', 'bPxRfiCYTESTVALUEKEY');

/** Says where the password is, so the reader needs it. */
const PLACES: readonly string[] = [
  'password: https://host/Path42',
  'the password is https://vault.example.com/ui/Prod42.',
  'DB_PASSWORD=https://vault.example.com:8200/ui/Prod42',
  '{"password": "https://host/Path42"}',
  'password: https://host/Path42?tab=2&view=all#Section2',
  'password: https://wiki.example.com/ops/Reset-Password-2024, ask Ops',
  'password: https://db1prod-cluster01.example.com/Path42',
  'password: https://host/Straße42/Prod',
  'password: op://Engineering/Database42/password',
  'password: s3://Bucket42/keys/prod',
  'password: HTTPS://HOST/PATH42',
  String.raw`password: C:\Keys\Prod42.txt`,
  String.raw`the password is C:\Users\Dev\.ssh\id_ed25519`,
  'password: D:/Keys/Prod42.kdbx',
  String.raw`password: C:\Schlüssel\Prod42\Datei.txt`,
  String.raw`password: "C:\Keys\Prod42.txt"`,
  'password: %DB_PASS42%',
  'the password is %DB_PASS42%, set by the installer',
  String.raw`password: %USERPROFILE%\Keys\Prod42.txt`,
  String.raw`password: %LocalAppData%\Keys\Prod42.txt`,
  'private key is /home/deploy/keys/prod42',
  'private key: /path/to/key42/deploy',
  'private_key=/home/deploy/keys/id_ed25519',
  'PRIVATE_KEY="/etc/ssl/private/server2.key"',
  'the private key is /Users/Dev42/.ssh/id_ed25519, not in the repo',
  'the api key is /etc/keys/prod42/main',
  'password: /run/secrets/db_password2',
  'start it with --password /run/secrets/db_password2',
  'secret: /var/lib/app/secrets/prod2;',
  'client secret is /c/Users/Dev42/client-secret',
];

/** A secret inside, or behind, something that looks like a place. */
const NOT_PLACES: ReadonlyArray<readonly [string, string]> = [
  [`password: https://admin:${PW}@host/Path42`, PW],
  [`password: https://admin:${PW}`, PW],
  [`password: https://${BODY}@host/Path42`, BODY],
  [`password: https://host/Path42?token=${BODY}`, BODY],
  ['password: https://host/Path42?token=abcd', 'abcd'],
  ['password: https://host/Path42?resetCode=4821', '4821'],
  [`password: https://host/Path42?t=${SHORT}`, SHORT],
  [`password: https://host/Path42?tab=2&k=${SHORT}`, SHORT],
  [`password: https://host/Path42#key=${SHORT}`, SHORT],
  [`the password is https://share.example.com/s#${BODY}`, BODY],
  [`password: https://share.example.com/p/${SHORT}`, SHORT],
  [`password: https://hooks.example.com/api/webhooks/42/${BODY}`, BODY],
  [`password: https://host/Path42,${PW}`, PW],
  [`password: https://host/Path42;${PW}`, PW],
  [`password: https://host/Path42:${PW}`, PW],
  [`password: https://host/Path42/${'a/'.repeat(130)}${BODY}`, BODY],
  [`password: C:\\Keys\\Prod42;${PW}`, PW],
  [`password: C:\\Keys\\${BODY}`, BODY],
  [`password: C:${PW}`, PW],
  [`password: %DB_PASS42%${PW}`, PW],
  [`password: %${runtimeJoin('Winter', '2024')}%`, runtimeJoin('Winter', '2024')],
  [`password: %${SHORT}%`, SHORT],
  [`password: 100%${PW}`, PW],
  [`private key is /${BODY}`, BODY],
  [`private key is /etc/keys/${BODY}`, BODY],
  [`private_key=/etc/keys/${SHORT}/main`, SHORT],
  [`API_KEY=/${SLASHED}`, SLASHED],
  [`the secret key is /${SLASHED}`, SLASHED],
  [`API_KEY=/D/8c/${BODY.replace(/\d/g, 'x')}9`, BODY.replace(/\d/g, 'x')],
  [`secret=/home/${BODY}+/a`, BODY],
  [`the access key is /home/deploy/keys42+${HEX}`, HEX],
  [`password: /etc/keys/${'a/'.repeat(130)}prod42/${BODY}`, BODY],
];

describe('a secret written in plain words', () => {
  it.each([...SECRETS, ...NOT_PLACES])('is masked and flagged: %s', (text, run) => {
    expect(redactSecretsStrict(text)).not.toContain(run);
    expect(detectSecret({ content: text, tags: [] }).flagged).toBe(true);
  });

  it.each([...NORMAL, ...PLACES])('leaves ordinary text as it is: %s', (text) => {
    expect(redactSecretsStrict(text)).toBe(text);
    expect(redactSecretsWide(text)).toBe(text);
    expect(detectSecret({ content: text, tags: [] }).flagged).toBe(false);
  });

  it('masks a one-word password with a digit that a sentence names', () => {
    const text = 'The password for the build server is marble19.';
    expect(redactSecretsStrict(text)).not.toContain('marble19');
    expect(detectSecret({ content: text, tags: [] }).flagged).toBe(true);
  });
});

it.each([
  ['The password for the build server is marble19.', 'The password for the build server is [REDACTED].'],
  ['Rotated the password for staging in commit: a1b2c3d4', 'Rotated the password for staging in commit: [REDACTED]'],
])('hides only the value, never the words around it: %s', (text, masked) => {
  expect(redactSecretsStrict(text)).toBe(masked);
});

// Known limits: these keep the password readable, as release 3.46.0 does.
it.each([
  'Type in walnut5stone as the password',
  'Move away from walnut5stone as the password',
  'Put on walnut5stone as the password',
  'Stay at walnut5stone as the password',
  'Ask for walnut5stone as the password',
  'The password for staging (postgres) is tiger42lake',
  'The password for staging - the old box is tiger42lake',
  'The password for staging now is tiger42lake',
  'The password for password reset is tiger42lake',
])('does not mask this kind of sentence yet: %s', (text) => {
  expect(redactSecretsStrict(text)).toBe(text);
});

const JWT = runtimeJoin('eyJ', BODY.slice(18), '.eyJ', HEX, '.', BODY.slice(0, 18));

// With no marks this one is not a JWT any more, so only the released mask, which runs first, hides it.
const JWT_WITH_MARK = JWT.replace('.', '_.');
const KEYS = [PW, SYM, `-${PW}`, BODY, HEX, `${HEX}.${BODY}`, JWT, JWT_WITH_MARK, ...KNOWN_KEYS];
const WAYS = [
  'use {}',
  'use `{}`',
  'token: {}',
  'token: `{}`',
  '**token:** {}',
  'token="{}"',
  'TOKEN=\n{}',
  'secret => {}',
  '--token {}',
  '--token "{}"',
  '--token={}',
  '--api-key {}',
  '--password {}',
  '--password "{}"',
  'password: {}',
  'password: `{}`',
  "password: '{}'",
  '**password:** {}',
  'DB_PASSWORD={}',
  'the password is {}',
  'the password is "{}"',
  'the password is: {}',
  'API key: {}',
  'API key: **{}**',
  'the API key is {}',
  'the API key is "{}"',
  'the access token is: {}',
  'Authorization: Basic {}',
  'Bearer {}',
  'SSWS {}',
  'AccountKey={}',
  'https://x.example.com/a?sig={}',
  'https://{}@git.example.com/a.git',
];

describe('a key that its shape gives away', () => {
  it('is masked and flagged with no name beside it', () => {
    const shown = NAMELESS_KEYS.filter((key) => {
      const text = `use ${key} here`;
      return redactSecretsStrict(text).includes(key) || !detectSecret({ content: text, tags: [] }).flagged;
    });
    expect(shown).toEqual([]);
  });
});

describe('the wide mask of the rules page', () => {
  it.each(WRAPS)('hides a secret in every form that the marks "%s" can hold', (outer) => {
    const shown = textsIn(outer).filter(([text, value]) => redactSecretsWide(text).includes(value));
    expect(shown.map(([text]) => text)).toEqual([]);
  });

  it.each([
    `token = \`${HEX}\``,
    `**API key:** ${HEX}`,
    `__Token:__ ${HEX}`,
    `Bearer \`${HEX}\``,
    `Authorization: \`Bearer ${HEX}\``,
    `**Authorization:** Basic \`${HEX}\``,
    `_${JWT}_`,
    `kubectl --token ${JWT} get pods`,
    `token: ${JWT}`,
    `tool --token ${BODY}_-__${HEX}`,
  ])('hides a named key, a header or a whole token: %s', (text) => expect(redactSecretsWide(text)).not.toContain(HEX));

  it('leaves no part of a key readable that the released mask hides', () => {
    const shown = WAYS.flatMap((way) => KEYS.map((key) => [way.replace('{}', () => key), key] as const)).filter(
      ([text, key]) => {
        const [wide, released] = [redactSecretsWide(text), redactSecretsStrict(text)];
        const parts = Array.from({ length: key.length - 4 }, (_, at) => key.slice(at, at + 5));
        return parts.some((part) => wide.includes(part) && !released.includes(part));
      },
    );
    expect(shown.map(([text]) => text)).toEqual([]);
  });
});

// Each piece opens a pattern again at every repeat, and the ending makes the last check of the pattern fail.
const REPEATS: ReadonlyArray<readonly [string, string]> = [
  ['apikey=', ''],
  ['apikey=1-', '('],
  ['apikey=my-', ''],
  ['client-secret=x/', ''],
  ['apikey=/etc/', ''],
  ['password=https://h/', '!'],
  ['password=\nA_', ''],
  ['apikey**', ''],
  ['token_', ':'],
  ['bearer `a', ''],
  ['--token ', ''],
  ['--token-', ' '],
  ['password for a ', ''],
  ['password: a', ''],
  ['password is ', ''],
  ['a as ', ''],
  ['[', ''],
  ['**', ''],
];

describe('a long text that opens a key pattern again and again', () => {
  it.each(REPEATS)('is read in time that grows with its length: %s', (piece, ending) => {
    const text = piece.repeat(20_000) + ending;
    const started = performance.now();
    redactSecretsWide(text);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

// Another rule matches a part of each text, so no order of the rules can mask all of it.
describe('a value that two rules each see a part of', () => {
  it.each([
    ['The password is Winter2024-Berlin on the staging box', 'Berlin'],
    ['the staging password is Marble1942-Tiger-77 for the portal', 'Tiger'],
    ['password: correcthorse42!battery', 'battery'],
    ['password: tiger42lake-stone!x9', 'x9'],
    ['password: bluehorse2024$prod', 'prod'],
    [`password is Kettle7stone,client_secret is ${HEX}`, HEX],
    [`The password is Kettle7stone,token: ${BODY}`, BODY],
    [`password: kettle7,api key: ${BODY}`, 'kettle7'],
    ['password: kettle7,password: otter9lake', 'otter9'],
    ['password is kettle7;passphrase is otter9lake', 'otter9'],
  ])('is masked whole: %s', (text, part) => {
    expect(redactSecretsStrict(text)).not.toContain(part);
    expect(redactSecretsWide(text)).not.toContain(part);
  });
});

describe('a long run of spaces after a password name', () => {
  it.each(['password:', 'password is', 'password for x', 'x as'])('is read quickly after "%s"', (name) => {
    const started = performance.now();
    redactSecretsWide(`${name}${' '.repeat(100_000)}end`);
    expect(performance.now() - started).toBeLessThan(1500);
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
