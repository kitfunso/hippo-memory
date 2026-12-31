/**
 * Secret detection for memory content: conservative provider-bounded patterns (a bare `sk-` in
 * prose must not flag). Flagged rows are never shared to the global store or injected as ambient
 * context outside their project; explicit recall is unaffected. Leaf module: no imports from
 * store/api/shared.
 */
import { mapJsonStrings } from './json.js';

/** Result of scanning one memory. `reason` names the tag or pattern that fired. */
export interface SecretDetection {
  flagged: boolean;
  reason: string | null;
}

/** Tags that flag a memory as secret, lower case; detectSecret folds a tag's case before the
 * lookup. */
export const SECRET_TAGS: ReadonlySet<string> = new Set([
  'secret',
  'api-key',
  'apikey',
  'credential',
  'credentials',
  'token',
  'password',
  'private-key',
]);

// Names that sit where a password or key would, and are not one.
const NOT_A_SECRET = String.raw`(?!1Password\b|Argon2|PBKDF2|OAuth2|Base64|(?:Ctrl|Alt|Shift|Cmd)\+)`;
// Printable ASCII without space and quotes, so a sentence written without spaces is not one password.
const PW = String.raw`[!#-&(-_a-~]`;
const PW_SAID = String.raw`[!#-&(-,.-_a-~]`;
// A piece that a generator made, not a name: a digit before a letter in 8 characters or more, letters that change
// case back and forth, or one long run. A doubtful name counts too, so it stays masked.
const RANDOM = String.raw`(?<![\w+-])(?=[\w+-]{8})[\w+-]*\d[A-Za-z]|[A-Za-z0-9]{24}`;
const MIXED_CASE = '[a-z][A-Z](?:[a-z][A-Z]|[A-Z]+[a-z])';
const NO_RANDOM = `(?!${PW}{0,256}(?:${RANDOM}|${MIXED_CASE}))`;
const VALUE_END = String.raw`(?:[,;)][.,;:)]*|:)?(?!${PW})`;
const FOLDERS = String.raw`${NO_RANDOM}[\w.~%+\\/-]*`;
// Only a number or a short word under a harmless name; any other link query may carry the secret.
const PLAIN_PARAM =
  String.raw`(?!\w*(?:[Kk]ey|[Tt]oken|[Ss]ecret|[Pp]ass|[Pp]w|[Ss]ig|[Aa]uth|[Cc]ode|[Cc]red|[Oo]tp|[Pp]in))` +
  String.raw`[a-z]\w*=(?:\d+|[A-Za-z]{1,7})(?!\w)`;
const LINK =
  String.raw`(?:[a-z][a-z+.-]{1,14}|s3|HTTPS?):\/\/[\w.-]+(?![\w.-])(?::\d{1,5})?${NO_RANDOM}` +
  String.raw`(?:\/[\w.~%+/-]*)?(?:\?${PLAIN_PARAM}(?:&${PLAIN_PARAM})*)?(?:#[\w.~%+/-]*)?`;
const DRIVE_PATH = String.raw`[A-Za-z]:[\\/]${FOLDERS}`;
// `%Winter2024%` is a password: a name has only letters, only capitals or an underscore.
const PERCENT_NAME = String.raw`%(?![A-Z]*[a-z][A-Za-z]*\d+%)[A-Za-z]+\d*(?:_[A-Za-z]*\d*)*%(?:[\\/]${FOLDERS})?`;
// The value says where the password is; a longer one than 256 characters is masked like any other.
const NOT_A_PLACE = `(?!(?!${PW}{257})(?:${LINK}|${DRIVE_PATH}|${PERCENT_NAME})${VALUE_END})`;
/** Each letter in both cases, for a pattern that reads names in any case and still tells ALL_CAPS apart. */
function anyCase(words: string): string {
  return words.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
}

// A key in base64 may open with a slash, so a path counts only under a folder that machines have. For patterns
// that ignore case, where MIXED_CASE says nothing.
const MACHINE_FOLDER = anyCase(
  'path|home|users|root|etc|var|run|opt|usr|srv|mnt|media|tmp|private|volumes|library|data|apps?|code|work|' +
    'workspaces?|projects?|repos?|secrets|keys|certs|config|vault|nix',
);
const NOT_A_PATH =
  String.raw`(?!(?!${PW}{257})\/(?:[c-eC-E]\/)?(?:${MACHINE_FOLDER})\/` +
  String.raw`(?!${PW}{0,256}(?:${RANDOM}))[\w.~%+/-]*${VALUE_END})`;

// `name:`, `name = value`, `name=value` or an empty `ALL_CAPS=`; after the "=" that ends base64 stands no value.
const SETTING_NAME = String.raw`(?:[\w.-]{1,64}|"[\w.-]{1,64}"|'[\w.-]{1,64}')`;
const NEXT_SETTING =
  String.raw`#{0,8}(?:${SETTING_NAME}(?:[^\S\r\n]{0,64}:(?!\S)|[^\S\r\n]{1,64}=(?!=)|=["']?[^\s"'=.,;:)\]}>])|` +
  String.raw`(?=[A-Z\d]{1,64}_)[A-Z][A-Z\d_]{1,64}=(?!=))`;
// A value may stand on a later line, but an empty DB_PASSWORD= must not take the next setting with it.
const TO_VALUE = String.raw`(?:[^\S\r\n]*|\s+(?!${NEXT_SETTING}))`;
const SECRET_NAME = anyCase(
  '(?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|passw(?:or)?d|(?<=_)(?:pwd|pass))' +
    '(?:[_-]?(?:key(?:[_-]?base)?|value|secret))?',
);

// A one-word password in a sentence has no capital to go by, so terms that hold a digit are named instead.
const TECH_WORD = anyCase(
  'hmac-sha|sha|md|base|utf|oauth|aes|rsa|ed|rfc|iso|int|uint|varchar|char|column|field|input|bytes|argon|' +
    'pbkdf|bcrypt|scrypt|http|issue|ticket|step',
);
const UNIT = anyCase('days?|chars?|characters?|digits?|bytes?|minutes?|hours?');
const TERMS = [
  String.raw`(?:${TECH_WORD})-?[0-9]{1,16}[A-Za-z0-9]{0,32}(?:-[A-Za-z0-9]{1,32}){0,8}`,
  // Ids such as AES-256 and pairs such as MFA/2FA.
  String.raw`[A-Z]{1,16}(?:-[0-9]{1,8}[A-Z]?){1,4}`,
  String.raw`[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}`,
  // Env and versioned names.
  String.raw`[A-Z][A-Z0-9]{0,32}(?:_[A-Z0-9]{1,32}){1,8}`,
  String.raw`[a-z][a-z0-9]{0,32}(?:_[a-z0-9]{1,32}){0,8}_v[0-9]{1,8}`,
  String.raw`[0-9]{1,8}(?:[-+][A-Za-z]{1,32}(?:-[A-Za-z]{1,32}){0,4}|${UNIT})`,
  // `-hashed` and its like, or a phrase that ends in a count.
  String.raw`[A-Za-z0-9]{1,32}(?:-[A-Za-z0-9]{1,32}){0,8}-(?:${anyCase('hashed|encoded|encrypted|protected')}|` +
    `${anyCase('signed|salted|based|only')})`,
  String.raw`(?:[A-Za-z0-9+]{1,32}-){0,8}[0-9]{1,8}-(?:${UNIT})`,
  // Dates, versions, round numbers and issue numbers.
  String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}|v?[0-9]{1,8}(?:\.[0-9]{1,8}){1,4}`,
  String.raw`[0-9]{1,3}(?:,[0-9]{3}){1,6}|[0-9]{0,16}0000|#[0-9]{1,16}`,
  // A file in the repo, with its line.
  String.raw`(?:[\w.-]{1,64}\/){1,16}[\w.-]{0,64}\.[A-Za-z]{1,8}(?::[0-9]{1,8})?`,
];
const NOT_A_TERM = String.raw`(?![*_]*(?:${TERMS.join('|')})[*_.,;:)?!]*(?!${PW}))`;
const PASSWORD_WORD = anyCase('pass(?:word|phrase)');
// It stops before `,password`, or a second password loses the name that gets it masked.
const WORDED_CHAR = String.raw`(?:(?![,;/]${PASSWORD_WORD})${PW})`;
// The value of a sentence rule: 6 or more characters with a digit, not code, a place, a term or a `a|b` rule.
const WORDED_VALUE =
  String.raw`(?=${PW}{0,128}[0-9])(?!\**(?:[$<{(/~.:=\[]|[\w$]+(?:[([<]|\.[A-Za-z_$])))` +
  String.raw`${NOT_A_SECRET}${NOT_A_PLACE}${NOT_A_TERM}(?!${PW}{0,128}\|)${WORDED_CHAR}{6,}(?<![.,;:)])`;
// A word of "password for the build server is": it ends no clause and opens no second statement.
const ABOUT_WORD =
  String.raw`(?!${anyCase('is')}:?[*_\x60]{0,3}(?!\S))` +
  String.raw`(?!(?:${anyCase('and|or|but')})[^\S\r\n]+` +
  String.raw`(?:${anyCase('the|a|an|my|our|your|its|their|check|user|username|host|login|port')})(?![\w-]))` +
  String.raw`(?!(?:${anyCase('because|when|while|after|since|if|until|so|before|where|once|unless|now')})(?![\w-]))` +
  // A word that ends the first statement, or an aside, so what follows is not the password's value.
  String.raw`(?!(?:${anyCase('changed|rotated|moved|expired|expires|reset|failed|leaked')})(?![\w-]))` +
  String.raw`(?![-–—(])\S{0,63}[^\s.,;:!?]`;
const ABOUT = String.raw`[^\S\r\n]+(?:${anyCase('for|of|on|to')})(?:[^\S\r\n]+${ABOUT_WORD}){1,8}`;
// Markdown marks that may close a label.
const CLOSING = '[*_`]{0,3}';
const IS = String.raw`[^\S\r\n]+${anyCase('is')}(?:[^\S\r\n]+(?:now|still))?:?${CLOSING}[^\S\r\n]+`;
// What stands between "password" and its value; `:=`, `::` and the shell's `:-` are code.
const COLON = String.raw`[^\S\r\n]?:(?![=:?+-])${CLOSING}[^\S\r\n]*`;
// "with the wrong password is" names a user or an error, so the bare "is" form stops there.
const NOT_WITH =
  String.raw`(?<!\b(?:${anyCase('with|without|has|have|no|wrong|empty|lost')})[^\S\r\n]+` +
  String.raw`(?:[\w-]{1,20}[^\S\r\n]+){0,3}${PASSWORD_WORD}['"\`*_]{0,3})`;
const NAMES_VALUE = `(?:${COLON}|${NOT_WITH}${IS}|${ABOUT}(?:${IS}|${COLON}))`;
// "use X as the password", only where the clause ends at that word.
const AS_PASSWORD =
  String.raw`['"\`’”]?[^\S\r\n]+as(?:[^\S\r\n]+(?:${anyCase('the|a|an|my|our|your|its|their')}))?` +
  String.raw`(?:[^\S\r\n]+[\w'-]{1,32}){0,2}[^\S\r\n]+${PASSWORD_WORD}` +
  String.raw`(?=[^\S\r\n]*(?:$|[\r\n.,;:!?()\[\]'"\`’”*])|` +
  String.raw`[^\S\r\n]+(?:${anyCase('for|on|to|in|at|of|and|or|when|with')})(?![\w-]))`;
// "failed on node01 as the password expired" names a machine; "to" and "with" may still lead to a password.
const NOT_A_HOST = String.raw`(?<!\b(?:${anyCase('on|in|at|from|for')})[^\S\r\n]{1,4}[([]?)`;
// A rule about the password, not the password.
// The words are tried first, so the look back over spaces runs only where they stand.
const NOT_A_LENGTH_RULE =
  String.raw`(?!(?=(?:min|minimum|max|maximum)-[0-9]+-(?:chars|characters|digits)(?![\w+/=-]))` +
  String.raw`(?<=${PASSWORD_WORD}:[^\S\r\n]*))`;

// A value here can overlap what another rule matches, so these are never applied one after another.
const SENTENCE_RULES: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: 'password-plain',
    re: new RegExp(
      String.raw`${PASSWORD_WORD}['"\`*_]{0,3}${NAMES_VALUE}['"\`‘“]?(?<value>${WORDED_VALUE})`,
    ),
  },
  // Starts where a run starts or after its opening bracket, or a long run is scanned from each character.
  {
    name: 'password-as',
    re: new RegExp(
      `${NOT_A_HOST}(?:(?<!${PW})|(?<=(?<!${PW})[([]))${WORDED_VALUE}(?=${AS_PASSWORD})`,
    ),
  },
];

const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
  { name: 'github-fine-grained-pat', re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  // A token may end in a hyphen, where `\b` holds only before a word character: a class that holds
  // `-` runs to its end, and a fixed length may also close on a hyphen.
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'stripe-key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}(?:\b|(?<=-))/ },
  // hk_ is hippo's own API key (sqlite/keys/auth.ts); npm, Hugging Face, GitLab and Slack webhook shapes
  // follow gitleaks' rules.
  { name: 'hippo-api-key', re: /\bhk_[a-z2-7]{24}\.[a-z2-7]{32}\b/ },
  { name: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: 'huggingface-token', re: /\bhf_[A-Za-z]{34}\b/ },
  { name: 'gitlab-token', re: /\bglpat-[\w-]{20,}/ },
  { name: 'cloudflare-token', re: /\bcf(?:k|ut|at)_[\w-]{40,}/ },
  { name: 'cloudflare-wrangler-token', re: /\bcfoat_[\w-]{20,}/ },
  { name: 'google-oauth-token', re: /\bya29\.[\w-]{20,}/ },
  // Entra client secrets run xxx8Q~ then 31-34 more characters; the `\dQ~` marker keeps prose out.
  {
    name: 'entra-client-secret',
    re: /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~-])/,
  },
  {
    name: 'slack-webhook',
    re: /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{43,56}/,
  },
  { name: 'private-key-block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  // sk-... (OpenAI/Anthropic) and sk_<vendor>_... shapes need a key-ish noun nearby (co-occurrence
  // guard), so prose like "the sk- prefix identifies API keys" does not flag but "prod API key
  // sk_live_..." does.
  { name: 'sk-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { name: 'sk-underscore-key', re: /\bsk_[A-Za-z0-9]+_[A-Za-z0-9_]{6,}\b/ },
  { name: 'sendgrid-key', re: /\bSG\.[\w-]{16,}\.[\w-]{16,}/ },
  // A password may hold symbols, so it runs to a space or quote; a digit and a capital keep prose out, and a
  // leading $ < { / ~ or a call or member access keeps code and paths out. Runs first, or a symbol tail stays.
  {
    name: 'password-value',
    re: new RegExp(
      String.raw`(?:[Pp]ass(?:w(?:or)?d|phrase)|PASS(?:W(?:OR)?D|PHRASE)|(?<=_)(?:pwd|pass|PWD|PASS))` +
        String.raw`['"]?\s*(?::=?|=>?)${TO_VALUE}['"]?(?![$<{(/~.:=]|[\w$]+(?:[([<]|\.[A-Za-z_$]))` +
        // Bounded, or one long run of "password:" takes seconds.
        `${NOT_A_SECRET}${NOT_A_PLACE}(?=${PW}{0,128}\\d)(?=${PW}{0,128}[A-Z])${PW}{8,}(?<![.,;:)])`,
    ),
  },
  {
    name: 'password-said',
    re: new RegExp(
      String.raw`\b[Pp]ass(?:word|phrase) is ['"]?(?![$<{(/~.]|[\w$]+(?:[([<]|\.[A-Za-z_$]))` +
        `${NOT_A_SECRET}${NOT_A_PLACE}(?=${PW_SAID}*\\d)(?=${PW_SAID}*[A-Z])${PW_SAID}{10,}(?<![.,;:)])`,
    ),
  },
  // A key named in words ("API key: ...", "the access token is ..."); a short leading word such as
  // `rotated-` marks prose unless a long random run follows, as after `gsk_`; 16+ keeps `sha256-hashed` out.
  {
    name: 'key-said',
    re: new RegExp(
      String.raw`\b(?:api[ _-]?key|(?:access|secret|private)[ _-]key|(?:access|auth)[ _-]token|client[ _-]secret)` +
        String.raw`(?:['"]?\s*[:=]\s*|\s+is\s+)['"]?` +
        NOT_A_SECRET +
        NOT_A_PATH +
        // Each look ahead is bounded, or one long run of "apikey=" takes minutes.
        String.raw`(?![a-z]{1,12}[-_/](?![\w+/=-]{0,128}[A-Za-z0-9]{20}))(?=[\w+/=-]{0,128}\d)` +
        String.raw`(?=[\w+/=-]{0,128}[a-z])(?![\w+/=-]{0,128}(?:\.\w|[([]))[\w+/=-]{16,}`,
      'i',
    ),
  },
  // Value needs 12+ token-safe chars and a digit, or `token = estimateTokens(...)` and
  // user:password@ templates would hide code lessons from ambient context. Secret names end in the
  // keyword (dbPassword), so the match opens there, no prefix scan; pwd and pass need a _ (OLDPWD,
  // bypass are not secrets).
  {
    name: 'secret-assignment',
    re: new RegExp(
      String.raw`(?:${SECRET_NAME}['"]?\s*(?::=?|=>?)${TO_VALUE}['"]?|(?<=--)${anyCase('password')}(?:=|\s+))` +
        NOT_A_PATH +
        NOT_A_LENGTH_RULE +
        String.raw`(?=[A-Za-z0-9_\-+/]*\d)[A-Za-z0-9_\-+/=]{12,}`,
    ),
  },
  // A storage account key is 64 bytes, so 86 base64 characters and `==`; a shorter value is a
  // localStorage key or an object path.
  {
    name: 'azure-storage-key',
    re: /(?:account|storage)[_-]?key["']?\s*[:=]\s*["']?[A-Za-z0-9+/]{86}==/i,
  },
  { name: 'url-password', re: /(?<=[A-Za-z0-9]:\/\/)[^\s/:@?#]*:(?=[^\s/@?#]*\d)[^\s/@?#]+(?=@)/ },
  // A clone address may hold a bare token as its login; a digit and 20 characters keep `deploy@` out.
  { name: 'url-token', re: /(?<=[A-Za-z0-9]:\/\/)(?=[\w.~%+-]*\d)[\w.~%+-]{20,}(?=@)/ },
];

// Run after every older rule, so a new shape can only add to what they mask; most follow gitleaks.
const PROVIDER_KEYS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'aws-session-key-id', re: /\bASIA[0-9A-Z]{16}\b/ },
  { name: 'digitalocean-token', re: /\bdo[opr]_v1_[a-f0-9]{64}\b/ },
  // No word border: the Bot API address writes `bot` right before the number.
  { name: 'telegram-bot-token', re: /(?<!\d)\d{8,10}:AA[\w-]{33}(?![\w-])/ },
  { name: 'twilio-api-key', re: /\bSK[0-9a-f]{32}\b/ },
  { name: 'gitlab-scim-token', re: /\bglsoat-[\w-]{20,}/ },
  { name: 'vault-token', re: /\bhv[sbr]\.[\w-]{24,}/ },
  { name: 'slack-app-token', re: /\bxapp-\d-[A-Z0-9]+-\d+-[a-z0-9]+/i },
  { name: 'grafana-cloud-token', re: /\bglc_[A-Za-z0-9+/]{32,}={0,3}/ },
  { name: 'new-relic-insert-key', re: /\bNRII-[\w-]{32,}/ },
  { name: 'clojars-token', re: /\bCLOJARS_[a-z0-9]{60}\b/i },
];

const KEYISH_CONTEXT_RE = /key|token|secret|credential|bearer|auth|password/i;
const CO_OCCURRENCE_GUARDED = new Set(['sk-style-key', 'sk-underscore-key']);

// redactSecretsStrict-only: too noisy for whole-entry memory scanning, worth hiding once text
// leaves the machine.
const STRICT_ONLY_PATTERNS: readonly RegExp[] = [
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\bauthorization["']?\s*[:=]\s*["']?basic\s+[A-Za-z0-9+/]{8,}={0,2}/gi,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /(?<=[A-Za-z0-9]:\/\/)[^\s/:@?#]*:[^\s/@?#]+(?=@)/g,
  // SharedAccessKeyName= has no `=` right after Key, so it stays.
  /\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/]{20,}={0,2}/gi,
  /(?<=[?&])sig=[A-Za-z0-9%+/=_-]{16,}/gi,
  /\bSSWS\s+[A-Za-z0-9_-]{20,}/gi,
];

/** Scan a memory's tags, content and lead-in for secret material; pure and deterministic, no
 * filesystem or store access. */
export function detectSecret(entry: {
  content: string;
  tags: string[];
  leadIn?: string | null;
}): SecretDetection {
  for (const tag of entry.tags) {
    if (SECRET_TAGS.has(tag.toLowerCase())) {
      return { flagged: true, reason: `tag:${tag.toLowerCase()}` };
    }
  }
  // Recall shows the two together, so a key-ish word in either one counts for the guard.
  const text = entry.leadIn ? `${entry.content}\n${entry.leadIn}` : entry.content;
  for (const { name, re } of [...SECRET_PATTERNS, ...PROVIDER_KEYS, ...SENTENCE_RULES]) {
    if (!re.test(text)) continue;
    if (CO_OCCURRENCE_GUARDED.has(name) && !KEYISH_CONTEXT_RE.test(text)) continue;
    return { flagged: true, reason: `pattern:${name}` };
  }
  return { flagged: false, reason: null };
}

/** Only a run's first character starts a match, so a long run is scanned once; a domain's first
 * label opens on a letter, so logo@2x.png and react@18.2.0 stay. */
const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;

/** `ssh -p 22 user@host` and `scheme://user@host` name a machine, not a person. */
const HOST_LOGIN = /(?:\b(?:ssh|scp|sftp|rsync|mosh)(?:\s+-\S+(?:\s+\d+)?)*\s+|:\/\/)$/;

/**
 * Memories never hold a person's raw email address (AGENTS.md); phone numbers are left alone, as their
 * patterns misfire on ids.
 */
export function maskEmails(text: string): string {
  return text.replace(EMAIL, (address, at: number) =>
    address.startsWith('git@') || HOST_LOGIN.test(text.slice(Math.max(0, at - 80), at))
      ? address
      : '[email]',
  );
}

/** The text a write keeps, plus what to tell its caller about secret material in it. */
export interface SecretVet {
  content: string;
  warnings: string[];
}

/** Write-time veto: every caller's text gets the strict redaction, typed or not, so no secret
 * reaches the store. */
export function vetSecrets(content: string): SecretVet {
  const kept = redactSecretsStrict(content);
  const warnings: string[] = [];
  if (kept !== content) {
    const found = detectSecret({ content, tags: [] }).reason;
    warnings.push(`secret-shaped text was redacted before storing${found ? ` (${found})` : ''}`);
  }
  return { content: kept, warnings };
}

/** Appended to a dead-letter row's error when `redactPayload` changed its body. */
export const DLQ_REDACTED_NOTE =
  'secret-shaped text redacted, signature dropped; replay needs --force';

/**
 * `vetSecrets` redaction for a raw webhook body: JSON stays valid for replay, and an untouched body
 * stays byte-identical so its signature still verifies.
 */
export function redactPayload(raw: string): string {
  return mapJsonStrings(raw, redactSecretsStrict);
}

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;

/** Where a text's secret-shaped run starts and ends, as offsets into it. */
export interface SecretSpan {
  readonly start: number;
  readonly end: number;
}

/** Each PEM/OpenSSH block through its END line, or to the end of a truncated block; one forward
 * scan, so no ReDoS. */
function pemBlocks(text: string): SecretSpan[] {
  const blocks: SecretSpan[] = [];
  PEM_BEGIN.lastIndex = 0;
  for (let begin = PEM_BEGIN.exec(text); begin; begin = PEM_BEGIN.exec(text)) {
    PEM_END.lastIndex = PEM_BEGIN.lastIndex;
    const end = PEM_END.exec(text);
    const to = end ? PEM_END.lastIndex : text.length;
    blocks.push({ start: begin.index, end: to });
    PEM_BEGIN.lastIndex = to;
  }
  return blocks;
}

function redactPemBlocks(text: string): string {
  let out = '';
  let from = 0;
  for (const block of pemBlocks(text)) {
    out += `${text.slice(from, block.start)}[REDACTED]`;
    from = block.end;
  }
  return out + text.slice(from);
}

// Global copies, so replace and matchAll see every match.
const everyMatch = ({ re }: { re: RegExp }): RegExp =>
  new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
const STRICT_PATTERNS: readonly RegExp[] = [
  ...SECRET_PATTERNS.map(everyMatch),
  ...STRICT_ONLY_PATTERNS,
  ...PROVIDER_KEYS.map(everyMatch),
];
const EVERY_PATTERN: readonly RegExp[] = [...STRICT_PATTERNS, ...SENTENCE_RULES.map(everyMatch)];

/**
 * Stricter redaction for text that leaves the machine: no co-occurrence guard, plus Bearer and
 * Basic auth headers and JWTs.
 */
export function redactSecretsStrict(text: string): string {
  if (!text) return text;
  // Where a sentence rule fires, every rule reads the raw text first, so none sees a value another has cut.
  const whole = SENTENCE_RULES.some(({ re }) => re.test(text))
    ? maskRuns(text, secretSpans(text))
    : text;
  // PEM blocks first: SECRET_PATTERNS only matches the BEGIN line.
  let result = redactPemBlocks(whole);
  for (const re of STRICT_PATTERNS) result = result.replace(re, '[REDACTED]');
  return result;
}

/** `text` with each span masked, and spans that overlap masked as one. */
function maskRuns(text: string, spans: readonly SecretSpan[]): string {
  let out = '';
  let from = 0;
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    if (start >= from) out += `${text.slice(from, start)}[REDACTED]`;
    from = Math.max(from, end);
  }
  return out + text.slice(from);
}

/** The runs redactSecretsStrict would hide, found on the raw text, so a caller cutting the text can
 * keep each run whole. */
export function secretSpans(text: string): SecretSpan[] {
  const spans = pemBlocks(text);
  for (const re of EVERY_PATTERN) {
    for (const m of text.matchAll(re)) {
      // A sentence rule names its value: the words around it stay.
      const end = m.index + m[0].length;
      spans.push({ start: end - (m.groups?.value ?? m[0]).length, end });
    }
  }
  return spans;
}

// The first read takes only the head of a JWT after `token:`, so the second read takes the rest.
const JWT_REST = /\[REDACTED\]\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

const MARK = `'"\`*_`;
// Group 1 stays: a code fence, so its block still reads as code, marks inside a word, and an empty
// pair of quotes, which is a value.
const MARKS = new RegExp(
  `(\`{3,}|` +
    String.raw`(?<=[^\s:=([{<,${MARK}])[${MARK}]+(?=[^\s:=.,;)\]}>${MARK}])|` +
    String.raw`(?<![${MARK}])(?:""|'')(?![${MARK}]))|[${MARK}]+`,
  'g',
);
// A single ` is ` stays, as the list reads that form itself.
const PASSWORD_IS = /\bpass(?:word|phrase)(?! is \S)\s+is(?=\s)/gi;
// Not after `--no-password`, which takes no value.
const FLAG_GAP = /[^\S\r\n](?<=--(?!no-|disabled-)[\w-]{1,64}.)(?=[^\S\r\n]*(?!--|[:=]|is\s)\S)/g;

// Forms that the list does not read, written as forms that it does: `**x**` as `x`, `--flag x` as
// `--flag=x`. Each character keeps its place.
function plainForm(text: string): string {
  return (
    text
      .replace(MARKS, (marks, kept?: string) => kept ?? ' '.repeat(marks.length))
      .replace(/\bis:(?=\s)/g, 'is ')
      // Only the password pattern knows this name, so `**password** is rotated-every-90-days` stays.
      .replace(PASSWORD_IS, (m) => 'passphrase='.padEnd(m.length))
      .replace(FLAG_GAP, '=')
  );
}

/** For the rules page and the Cursor turn file: redactSecretsStrict, then a second read through Markdown marks and
 * command-line flags, which can only hide more. */
export function redactSecretsWide(text: string): string {
  const masked = redactSecretsStrict(text);
  const plain = plainForm(masked);
  const spans = [...EVERY_PATTERN, JWT_REST]
    .flatMap((re) => [...plain.matchAll(re)])
    // A marked word after "bearer" may be a name from the code, so it needs a digit.
    .filter(([hit]) => !/^bearer\D+$/i.test(hit))
    .map(({ 0: hit, index }) => ({ start: index, end: index + hit.length }));
  return maskRuns(masked, spans);
}
