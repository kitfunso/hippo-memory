import { describe, expect, it } from 'vitest';
import { createDeliveryRecorder } from '../../src/api/delivery/delivery-recorder.js';
import type { Ledger } from '../../src/base/ports/store.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { githubArtifactRef } from '../../src/entry/session-text.js';
import { createdPullRefs, seenBlockHashes, sessionLinkInputs } from '../_helpers/session-link-inputs.js';
import { SESSION_LINK_TRANSCRIPTS, SHARED_TRANSCRIPT_MAX_CHARS } from '../_helpers/session-link-transcripts.js';
import { parseGitHubEnterpriseUrl } from '../../src/surface/connectors/github/site.js';

const NOT_JSON = 'not json\n{"truncated":\n';

const jsonl = (...lines: readonly JsonValue[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

const bashCall = (id: string, command: string, name = 'Bash'): JsonValue => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { command } }] },
});

const toolResult = (id: string, content: JsonValue, isError?: boolean): JsonValue => {
  const block: JsonObject = { type: 'tool_result', tool_use_id: id, content };
  if (isError !== undefined) block.is_error = isError;
  return { type: 'user', message: { role: 'user', content: [block] } };
};

const assistantText = (text: string): JsonValue => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

const prompt = (content: JsonValue, extra: JsonObject = {}): JsonValue => ({
  type: 'user',
  message: { role: 'user', content },
  ...extra,
});

const attachment = (hookEvent: string, content: JsonValue, type = 'hook_additional_context'): JsonValue => ({
  type: 'attachment',
  attachment: { type, hookEvent, content },
});

const PULL_42 = 'https://github.com/acme/api/pull/42';
const REF_42 = 'github://acme/api/pull/42';

const refsOf = (command: string, result: string, name = 'Bash'): string[] =>
  createdPullRefs(jsonl(bashCall('t1', command, name), toolResult('t1', result)));

describe('createdPullRefs', () => {
  it('gives the ref of the pull a successful gh pr create printed', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --title "x" --body "y"'),
        toolResult('t1', 'https://github.com/acme/api/pull/42\n'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
    expect(refs).toEqual([githubArtifactRef('acme/api', { kind: 'pull', number: 42 }, undefined)]);
  });

  it('keeps a GHES host in the ref', () => {
    const refs = createdPullRefs(
      jsonl(bashCall('t1', 'gh pr create --fill'), toolResult('t1', 'https://ghe.example.com/acme/api/pull/7')),
    );
    expect(refs).toEqual(['github://ghe.example.com/acme/api/pull/7']);
    expect(refs).toEqual([githubArtifactRef('acme/api', { kind: 'pull', number: 7 }, 'ghe.example.com')]);
  });

  it('names a GHES host the way the connector does, lowercased and without its port', () => {
    const site = parseGitHubEnterpriseUrl('https://ghe.example.com:8443');
    const connectorRef = githubArtifactRef('o/r', { kind: 'pull', number: 7 }, site.host);
    for (const url of [
      'https://ghe.example.com:8443/o/r/pull/7',
      'https://GHE.Example.com/o/r/pull/7',
      'https://ghe.example.com:443/o/r/pull/7',
    ]) {
      const refs = createdPullRefs(jsonl(bashCall('t1', 'gh pr create'), toolResult('t1', url)));
      expect(refs).toEqual([connectorRef]);
    }
    expect(connectorRef).toBe('github://ghe.example.com/o/r/pull/7');
  });

  it('gives the same ref for github.com with and without a port', () => {
    const refs = createdPullRefs(
      jsonl(bashCall('t1', 'gh pr create'), toolResult('t1', 'https://github.com:443/acme/api/pull/42')),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
  });

  it('counts a call when one shell segment starts with gh pr create', () => {
    for (const command of [
      'cd /repo && gh pr create --fill',
      'git push || true; gh pr create --fill',
      'git push\n  gh pr create --fill',
      'gh pr create --fill | tee out.txt',
      '  gh   pr   create',
    ]) {
      const refs = createdPullRefs(
        jsonl(bashCall('t1', command), toolResult('t1', 'https://github.com/acme/api/pull/42')),
      );
      expect(refs, command).toEqual(['github://acme/api/pull/42']);
    }
  });

  it('gives nothing for a call that only names gh pr create', () => {
    for (const command of [
      'echo "run gh pr create"',
      'echo gh pr create',
      'git commit -m "docs: say gh pr create"',
      'gh pr view 42 # gh pr create',
      'gh pr created',
    ]) {
      const refs = createdPullRefs(
        jsonl(bashCall('t1', command), toolResult('t1', 'https://github.com/acme/api/pull/42')),
      );
      expect(refs, command).toEqual([]);
    }
  });

  it('counts a PowerShell call the same way', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill', 'PowerShell'),
        toolResult('t1', 'https://github.com/acme/api/pull/42'),
        bashCall('t2', 'echo "run gh pr create"', 'PowerShell'),
        toolResult('t2', 'https://github.com/acme/api/pull/43'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
  });

  it('splits the command only at separators outside quotes and escapes', () => {
    const none: ReadonlyArray<readonly [string, string]> = [
      ["Write-Output 'text; gh pr create --fill; https://github.com/acme/api/pull/42'", 'PowerShell'],
      ['echo "a; gh pr create --fill"', 'Bash'],
      ["echo 'a && gh pr create --fill'", 'Bash'],
      ['echo "a\ngh pr create --fill"', 'Bash'],
      ['echo a\\; gh pr create --fill', 'Bash'],
      ['echo "a \\" ; gh pr create --fill"', 'Bash'],
      ['Write-Output a`; gh pr create --fill', 'PowerShell'],
      ['Write-Output "a`" ; gh pr create --fill"', 'PowerShell'],
    ];
    for (const [command, name] of none) {
      expect(refsOf(command, PULL_42, name), command).toEqual([]);
    }
    const counted: ReadonlyArray<readonly [string, string]> = [
      ['cd repo && gh pr create --fill', 'Bash'],
      ["echo 'a;b' && gh pr create --fill", 'Bash'],
      ['echo "a\\"b"; gh pr create --fill', 'Bash'],
      ["Write-Output 'it''s'; gh pr create --fill", 'PowerShell'],
      ['Write-Output "a;b"; gh pr create --fill', 'PowerShell'],
      ['gh pr \\\ncreate --fill', 'Bash'],
      ['gh pr `\r\ncreate --fill', 'PowerShell'],
      ['cd C:\\repo\\; gh pr create --fill', 'PowerShell'],
    ];
    for (const [command, name] of counted) {
      expect(refsOf(command, PULL_42, name), command).toEqual([REF_42]);
    }
  });

  it('skips NAME=value words before gh pr create', () => {
    for (const command of [
      'GH_REPO=acme/api gh pr create --fill',
      'GH_REPO="acme/api" GH_HOST=github.com gh pr create',
      "NOTE='two words' gh pr create",
      'cd /repo && _X1=1 gh pr create --fill',
      'GH_REPO=acme/api \\\n  gh pr create --fill',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([REF_42]);
    }
    for (const command of [
      'echo gh pr create',
      'GH_REPO=acme/api echo gh pr create',
      'GH_REPO=acme/api',
      '1X=a gh pr create --fill',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([]);
    }
  });

  it('skips do, then, else, time, ! and a PowerShell assignment before gh pr create', () => {
    for (const command of [
      'if true; then gh pr create --fill; fi',
      'if false; then echo no; else gh pr create --fill; fi',
      'for b in a; do gh pr create --head $b --fill; done',
      'time gh pr create --fill',
      '! gh pr create --fill',
      'time GH_REPO=acme/api gh pr create --fill',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([REF_42]);
    }
    expect(refsOf('$pr = gh pr create --fill', PULL_42, 'PowerShell')).toEqual([REF_42]);
    expect(refsOf('$script:pr = gh pr create --fill', PULL_42, 'PowerShell')).toEqual([REF_42]);
    expect(refsOf('$pr = echo gh pr create', PULL_42, 'PowerShell')).toEqual([]);
    expect(refsOf('$pr = gh pr create --fill', PULL_42, 'Bash')).toEqual([]);
    expect(refsOf('echo do gh pr create --fill', PULL_42)).toEqual([]);
  });

  it('starts a segment after (, {, $( and a Bash backtick', () => {
    const counted: ReadonlyArray<readonly [string, string]> = [
      ['out=$(gh pr create --fill)', 'Bash'],
      ['(cd x && gh pr create --fill)', 'Bash'],
      ['{ cd x; gh pr create --fill; }', 'Bash'],
      ['out=`gh pr create --fill`', 'Bash'],
      ['echo $(date) && out=$(GH_REPO=acme/api gh pr create --fill)', 'Bash'],
      ['echo ${HOME}; { gh pr create --fill; }', 'Bash'],
      ['if ($?) { gh pr create --fill }', 'PowerShell'],
      ['if ($ok) {gh pr create --fill}', 'PowerShell'],
      ['$url = $(gh pr create --fill)', 'PowerShell'],
      ['$url = (gh pr create --fill)', 'PowerShell'],
    ];
    for (const [command, name] of counted) {
      expect(refsOf(command, PULL_42, name), command).toEqual([REF_42]);
    }
    const none: ReadonlyArray<readonly [string, string]> = [
      ['echo $(date) gh pr create --fill', 'Bash'],
      ['echo ${X} gh pr create --fill', 'Bash'],
      ['out=$(gh pr create --dry-run)', 'Bash'],
      ['Write-Output `(gh pr create --fill`)', 'PowerShell'],
    ];
    for (const [command, name] of none) {
      expect(refsOf(command, PULL_42, name), command).toEqual([]);
    }
  });

  it('skips heredoc bodies', () => {
    for (const command of [
      'gh pr comment 42 --body-file - <<EOF\ngh pr create --fill\nEOF',
      "gh pr comment 42 --body-file - <<'EOF'\nnote\ngh pr create --fill\nEOF\n",
      'cat <<-EOF\n\tgh pr create --fill\n\tEOF',
      'cat <<"END" | tee f\ngh pr create --fill\nEND',
      'cat <<EOF\ngh pr create --fill',
      'cat <<EOF\nEOF2\ngh pr create --fill\nEOF',
      'cat <<A <<B\ngh pr create --fill\nA\ngh pr create --fill\nB',
      'cat <<EOF\r\ngh pr create --fill\r\nEOF',
      'cat <<EOF\n\tgh pr create --fill\n\tEOF',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([]);
    }
    for (const command of [
      'cat <<EOF > notes.md\ntext\nEOF\ngh pr create --fill',
      'cat <<EOF\r\ntext\r\nEOF\r\ngh pr create --fill',
      'cat <<<EOF\ngh pr create --fill',
      "cat <<'A' <<B\none\nA\ntwo\nB\ngh pr create --fill",
      'gh pr create --fill <<EOF\nbody\nEOF',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([REF_42]);
    }
  });

  it('counts a create whose body comes from a heredoc inside quotes, once', () => {
    const command =
      'gh pr create --title "x" --body "$(cat <<\'EOF\'\n## Summary\n- a; b\ngh pr create --fill\nEOF\n)"';
    expect(refsOf(command, PULL_42)).toEqual([REF_42]);
    expect(refsOf(command, `${PULL_42}\nhttps://github.com/acme/web/pull/9`)).toEqual([]);
  });

  it('reads a command inside double quotes the way the shell reads it', () => {
    const two = `${PULL_42}\nhttps://github.com/acme/web/pull/9`;
    const heredoc = ["gh pr create --title t --body \"$(cat <<'EOF'", 'Say "hi.', 'EOF', ')"'].join('\n');
    expect(refsOf(`${heredoc} && echo done`, PULL_42)).toEqual([REF_42]);
    const withCreateLine = [
      "gh pr create --title t --body \"$(cat <<'EOF'",
      'Say "hi.',
      'gh pr create --fill',
      'EOF',
      ')"',
    ].join('\n');
    expect(refsOf(withCreateLine, two)).toEqual([]);
    expect(refsOf(withCreateLine, PULL_42)).toEqual([REF_42]);
    expect(refsOf('body="$(printf \'%s\' "it\'s")"; gh pr create --body "$body"', PULL_42)).toEqual([REF_42]);
    expect(refsOf('gh pr create --body "$(echo $(date) | tr a b)" --fill', PULL_42)).toEqual([REF_42]);
    expect(refsOf('x="$(gh pr create --fill)"', PULL_42)).toEqual([REF_42]);
    expect(refsOf('$u = "$(gh pr create --fill)"', PULL_42, 'PowerShell')).toEqual([REF_42]);
    expect(refsOf('gh pr create --body "$(cat f)" --dry-run', PULL_42)).toEqual([]);
    expect(refsOf('echo "\\$(gh pr create --fill)"', PULL_42)).toEqual([]);
  });

  it('reads a PowerShell here-string body as text and goes on after its closing line', () => {
    const lines = ["$body = @'", "It's ready.", "'@", 'gh pr create --title t --body $body'];
    for (const eol of ['\n', '\r\n']) {
      expect(refsOf(lines.join(eol), PULL_42, 'PowerShell'), JSON.stringify(eol)).toEqual([REF_42]);
    }
    for (const command of [
      "$body = @'\nIt's ready.\n'@; gh pr create --title t --body $body",
      '$b=@"\nSay "hi" to it\'s.\n"@\ngh pr create --body $b',
      "$b = @'  \nnote\n'@\ngh pr create --body $b",
      "$b = @'\n'@\ngh pr create --body $b",
      "Write-Output @'x'@; gh pr create --fill",
    ]) {
      expect(refsOf(command, PULL_42, 'PowerShell'), command).toEqual([REF_42]);
    }
  });

  it('never counts a create that sits inside a PowerShell here-string', () => {
    const two = `${PULL_42}\nhttps://github.com/acme/web/pull/9`;
    expect(refsOf("$b = @'\ngh pr create --fill\n'@\necho $b", PULL_42, 'PowerShell')).toEqual([]);
    expect(refsOf("$b = @'\ngh pr create --fill\n'@\ngh pr create --body $b", two, 'PowerShell')).toEqual([]);
    expect(refsOf("$b = @'\ngh pr create --fill", PULL_42, 'PowerShell')).toEqual([]);
    const apostrophes = "$b = @'\nit's\ngh pr create --fill\nthat's\n'@\ngh pr create --body $b";
    expect(refsOf(apostrophes, two, 'PowerShell')).toEqual([]);
    expect(refsOf(apostrophes, PULL_42, 'PowerShell')).toEqual([REF_42]);
  });

  it('has no here-strings in Bash', () => {
    expect(refsOf("echo @'\nIt's ready.\n'@\ngh pr create --fill", PULL_42, 'Bash')).toEqual([]);
  });

  it('reads a comment to the end of the line and a # inside a word as text', () => {
    for (const name of ['Bash', 'PowerShell']) {
      expect(refsOf("# don't forget\ngh pr create --fill", PULL_42, name), name).toEqual([REF_42]);
      expect(refsOf("# don't forget\r\ngh pr create --fill", PULL_42, name), name).toEqual([REF_42]);
      expect(refsOf('echo a#b && gh pr create --fill', PULL_42, name), name).toEqual([REF_42]);
      expect(refsOf("gh pr create --fill # it's done\necho ok", PULL_42, name), name).toEqual([REF_42]);
      expect(refsOf('gh pr create --fill # --dry-run', PULL_42, name), name).toEqual([REF_42]);
      expect(refsOf('# note; gh pr create --fill', PULL_42, name), name).toEqual([]);
      expect(refsOf('gh pr create --title a#b --dry-run', PULL_42, name), name).toEqual([]);
    }
  });

  it('skips if and elif before gh pr create', () => {
    for (const command of [
      'if gh pr create --fill; then echo ok; fi',
      'if false; then echo no; elif gh pr create --fill; then echo ok; fi',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([REF_42]);
    }
    expect(refsOf('if echo gh pr create; then echo ok; fi', PULL_42)).toEqual([]);
  });

  it('reads a glued PowerShell assignment as the assignment and the next word', () => {
    for (const command of [
      '$u=gh pr create --fill',
      '$script:u=gh pr create --fill',
      '$u= gh pr create --fill',
      '$a=$b=gh pr create --fill',
    ]) {
      expect(refsOf(command, PULL_42, 'PowerShell'), command).toEqual([REF_42]);
    }
    expect(refsOf('$u=echo gh pr create', PULL_42, 'PowerShell')).toEqual([]);
    expect(refsOf('$u=gh pr create --fill', PULL_42, 'Bash')).toEqual([]);
  });

  it('gives nothing for gh pr create with --dry-run', () => {
    for (const command of [
      'gh pr create --dry-run',
      'gh pr create --fill --dry-run=true',
      'cd /repo && gh pr create --dry-run --fill && gh pr view 12',
    ]) {
      expect(refsOf(command, PULL_42), command).toEqual([]);
    }
    const body = 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/api/pull/12';
    expect(refsOf('gh pr create --dry-run --body x', body)).toEqual([]);
    expect(refsOf('gh pr create --body "try --dry-run first"', PULL_42)).toEqual([REF_42]);
    expect(refsOf('gh pr create --dry-run=false', PULL_42)).toEqual([REF_42]);
    expect(refsOf('gh pr create --dry-run && gh pr create --fill', PULL_42)).toEqual([REF_42]);
  });

  it('accepts from one up to as many distinct pull URLs as the call has create segments', () => {
    const two = `${PULL_42}\nhttps://github.com/acme/web/pull/9`;
    const three = `${two}\nhttps://github.com/acme/web/pull/10`;
    const refs = ['github://acme/api/pull/42', 'github://acme/web/pull/9'];
    expect(refsOf('gh pr create --fill && gh pr create --head x', two)).toEqual(refs);
    expect(refsOf('gh pr create --fill; GH_REPO=acme/web gh pr create', two)).toEqual(refs);
    expect(refsOf('gh pr create --fill && gh pr create --head x', PULL_42)).toEqual([REF_42]);
    expect(refsOf('gh pr create --fill && gh pr create --head x', three)).toEqual([]);
    expect(refsOf('gh pr create --fill && gh pr view 12', two)).toEqual([]);
    expect(refsOf('gh pr create --fill && gh pr create --dry-run', two)).toEqual([]);
  });

  it('lets a gh pr create inside a loop print any number of pull URLs', () => {
    const two = `${PULL_42}\nhttps://github.com/acme/web/pull/9`;
    const refs = ['github://acme/api/pull/42', 'github://acme/web/pull/9'];
    for (const command of [
      'for b in a b; do url=$(gh pr create --head $b --fill); echo $url; done',
      'for b in a b; do gh pr create --head $b --fill; done',
      'while read b; do gh pr create --head $b --fill; done < branches.txt',
      'until false; do gh pr create --fill; done',
      'cd repo && for b in a b; do\n  gh pr create --head $b --fill\ndone',
    ]) {
      expect(refsOf(command, two), command).toEqual(refs);
    }
    expect(refsOf("foreach ($b in 'a','b') { gh pr create --head $b --fill }", two, 'PowerShell')).toEqual(refs);
    expect(refsOf('for b in a b; do echo $b; done; gh pr create --fill', two)).toEqual([]);
    expect(refsOf('for b in a b; do echo $b; done', two)).toEqual([]);
  });

  it('ends a loop at done in Bash and never in PowerShell', () => {
    const two = `${PULL_42}\nhttps://github.com/acme/web/pull/9`;
    const refs = ['github://acme/api/pull/42', 'github://acme/web/pull/9'];
    expect(refsOf('for b in a b; do echo $b; done; gh pr create --fill', two)).toEqual([]);
    expect(refsOf('for b in a b; do echo $b; done; gh pr create --fill', PULL_42)).toEqual([REF_42]);
    expect(refsOf('for b in a b; do gh pr create --head $b --fill; done; gh pr create --fill', two)).toEqual(refs);
    const powershell = "foreach ($b in 'a','b') { echo $b }; done; gh pr create --fill";
    expect(refsOf(powershell, two, 'PowerShell')).toEqual(refs);
    expect(refsOf(powershell, PULL_42, 'PowerShell')).toEqual([REF_42]);
    expect(refsOf('foreach ($b in $x) { gh pr create --fill }; done; gh pr create --fill', two, 'PowerShell')).toEqual(
      refs,
    );
  });

  it('reads a segment of 20000 NAME=value words and then gh pr create', () => {
    const assignments = 'A=x '.repeat(20_000);
    expect(refsOf(`${assignments}gh pr create --fill`, PULL_42)).toEqual([REF_42]);
    expect(refsOf(`${assignments}gh pr create --fill`, PULL_42, 'PowerShell')).toEqual([REF_42]);
    expect(refsOf(`${assignments}echo gh pr create`, PULL_42)).toEqual([]);
    const variables = '$a = '.repeat(20_000);
    expect(refsOf(`${variables}gh pr create --fill`, PULL_42, 'PowerShell')).toEqual([REF_42]);
    expect(refsOf(`${'$a=$b='.repeat(2_000)}gh pr create --fill`, PULL_42, 'PowerShell')).toEqual([REF_42]);
  });

  it('gives nothing when gh says the pull request already exists', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        toolResult(
          't1',
          'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/acme/api/pull/42',
          false,
        ),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('drops a result for the gh already exists line and not for other already exists text', () => {
    const diagnostic = 'a pull request for branch "x" into branch "main" already exists:';
    expect(
      refsOf("echo 'cache already exists:' && gh pr create --fill", `cache already exists: /tmp/x\n${PULL_42}`),
    ).toEqual([REF_42]);
    expect(refsOf('gh pr create --fill', `${diagnostic}\n${PULL_42}`)).toEqual([]);
    expect(refsOf('gh pr create --fill', `note\n${diagnostic}\n${PULL_42}`)).toEqual([]);
  });

  it('reads the gh already exists line in one pass, whatever the line holds', () => {
    const prefix = 'a pull request for branch ';
    const suffix = ' already exists:';
    expect(refsOf('gh pr create --fill', `${prefix.repeat(20_000)}\n${PULL_42}`)).toEqual([REF_42]);
    const real = 'a pull request for branch "x" into branch "main" already exists:';
    expect(refsOf('gh pr create --fill', `${real}\n${PULL_42}`)).toEqual([]);
    expect(refsOf('gh pr create --fill', `${prefix.repeat(20_000)}x${suffix}\n${PULL_42}`)).toEqual([]);
    for (const eol of ['\n', '\r', '\r\n', ' ', ' ']) {
      const split = `${prefix}"x"${eol}${suffix} yes${eol}${PULL_42}`;
      expect(refsOf('gh pr create --fill', split), JSON.stringify(eol)).toEqual([REF_42]);
      const joined = `${prefix}"x"${suffix}${eol}${PULL_42}`;
      expect(refsOf('gh pr create --fill', joined), JSON.stringify(eol)).toEqual([]);
    }
    expect(refsOf('gh pr create --fill', `${prefix}${suffix}\n${PULL_42}`)).toEqual([REF_42]);
    expect(refsOf('gh pr create --fill', `${prefix}x${suffix}\n${PULL_42}`)).toEqual([]);
  });

  it('reads each pull URL whole and matches its path', () => {
    const query = 'https://github.com?next=/acme/api/pull/41';
    expect(refsOf('gh pr create --fill', `${query}\n${PULL_42}`)).toEqual([REF_42]);
    expect(refsOf('gh pr create --fill', query)).toEqual([]);
    expect(refsOf('gh pr create --fill', 'https://github.com/acme/api/issues/3#/acme/api/pull/41')).toEqual([]);
    expect(refsOf('gh pr create --fill', 'https://github.com/acme/api?x=/acme/api/pull/41')).toEqual([]);
    expect(refsOf('gh pr create --fill', 'https://user@github.com/acme/api/pull/42')).toEqual([]);
    for (const url of [
      `${PULL_42}?diff=split#files`,
      `${PULL_42}/files`,
      `see ${PULL_42}.`,
      `<${PULL_42}>`,
      `{"url":"${PULL_42}"}`,
    ]) {
      expect(refsOf('gh pr create --fill', url), url).toEqual([REF_42]);
    }
  });

  it('gives nothing when the result holds two pull URLs', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill && gh pr view 12'),
        toolResult('t1', 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/api/pull/12'),
        bashCall('t2', 'gh pr create --fill'),
        toolResult('t2', 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/web/pull/42'),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for a pull URL that only appears in text', () => {
    const refs = createdPullRefs(
      jsonl(
        prompt('see https://github.com/acme/api/pull/42 and run gh pr create'),
        assistantText('I will run gh pr create; the result is https://github.com/acme/api/pull/43'),
        bashCall('t1', 'echo done'),
        toolResult('t1', 'done'),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for a failed gh pr create', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        toolResult(
          't1',
          'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/acme/api/pull/42',
          true,
        ),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for a pull URL printed by another command', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr view 42 --json url'),
        toolResult('t1', 'https://github.com/acme/api/pull/42'),
        bashCall('t2', 'gh pr list'),
        toolResult('t2', 'https://github.com/acme/api/pull/41'),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing when the command is not a Bash call', () => {
    const refs = createdPullRefs(
      jsonl(bashCall('t1', 'gh pr create --fill', 'Task'), toolResult('t1', 'https://github.com/acme/api/pull/42')),
    );
    expect(refs).toEqual([]);
  });

  it('pairs a result with its call by tool_use_id', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        bashCall('t2', 'ls'),
        toolResult('t2', 'https://github.com/acme/api/pull/99'),
        toolResult('t1', 'https://github.com/acme/api/pull/42'),
        toolResult('t3', 'https://github.com/acme/api/pull/100'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
  });

  it('reads a result held as text blocks', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'cd /repo && gh pr create --fill'),
        toolResult('t1', [
          { type: 'text', text: 'Creating pull request' },
          { type: 'text', text: 'https://github.com/acme/api/pull/5' },
        ]),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/5']);
  });

  it('collapses duplicates to one ref and keeps first-seen order', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        toolResult('t1', 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/api/pull/42'),
        bashCall('t2', 'gh pr create --fill'),
        toolResult('t2', 'https://github.com/acme/web/pull/9'),
        bashCall('t3', 'gh pr create --fill'),
        toolResult('t3', 'https://github.com/acme/api/pull/42'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42', 'github://acme/web/pull/9']);
  });

  it('skips lines that are not JSON objects and results with no pull URL', () => {
    const refs = createdPullRefs(
      NOT_JSON +
        jsonl(
          [1, 2],
          null,
          bashCall('t1', 'gh pr create --fill'),
          toolResult('t1', 'error: no commits between main and x'),
          bashCall('t2', 'gh pr create --fill'),
          toolResult('t2', 'https://github.com/acme/api/issues/3'),
        ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for an empty transcript', () => {
    expect(createdPullRefs('')).toEqual([]);
  });
});

describe('seenBlockHashes', () => {
  it('pairs each UserPromptSubmit attachment with the prompt it fired under', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('first prompt'),
        attachment('UserPromptSubmit', ['block one']),
        prompt('second prompt'),
        attachment('UserPromptSubmit', ['block two']),
      ),
    );
    expect(pairs).toEqual([
      { promptHash: blockHash('first prompt'), blockHash: blockHash('block one') },
      { promptHash: blockHash('second prompt'), blockHash: blockHash('block two') },
    ]);
  });

  it('hashes a content array the way the transcript reader joins it', () => {
    const pairs = seenBlockHashes(jsonl(prompt('p'), attachment('UserPromptSubmit', ['line a', 'line b'])));
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('line a\nline b') }]);
  });

  it('hashes a string content as is', () => {
    const pairs = seenBlockHashes(jsonl(prompt('p'), attachment('UserPromptSubmit', 'plain block')));
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('plain block') }]);
  });

  it('ignores attachments from any other hook event', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('p'),
        attachment('SessionStart', ['start block']),
        attachment('PostToolUse', ['tool block']),
        attachment('PreCompact', ['compact block']),
        attachment('UserPromptSubmit', ['kept block']),
        attachment('UserPromptSubmit', ['not a hook attachment'], 'queued_command'),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('kept block') }]);
  });

  it('gives two identical blocks in two turns as two pairs, in order', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('turn one'),
        attachment('UserPromptSubmit', ['same block']),
        prompt('turn two'),
        attachment('UserPromptSubmit', ['same block']),
      ),
    );
    expect(pairs).toEqual([
      { promptHash: blockHash('turn one'), blockHash: blockHash('same block') },
      { promptHash: blockHash('turn two'), blockHash: blockHash('same block') },
    ]);
  });

  it('gives two attachments under one prompt as two pairs with that prompt', () => {
    const pairs = seenBlockHashes(
      jsonl(prompt('p'), attachment('UserPromptSubmit', ['a']), attachment('UserPromptSubmit', ['b'])),
    );
    expect(pairs.map((p) => p.promptHash)).toEqual([blockHash('p'), blockHash('p')]);
    expect(pairs.map((p) => p.blockHash)).toEqual([blockHash('a'), blockHash('b')]);
  });

  it('drops an attachment that has no prompt before it', () => {
    const pairs = seenBlockHashes(
      jsonl(attachment('UserPromptSubmit', ['orphan']), prompt('p'), attachment('UserPromptSubmit', ['x'])),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('x') }]);
  });

  it('does not take a meta line, a compact summary or a tool result as the prompt', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('real prompt'),
        prompt('meta text', { isMeta: true }),
        prompt('summary text', { isCompactSummary: true }),
        toolResult('t1', 'output'),
        attachment('UserPromptSubmit', ['b']),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('real prompt'), blockHash: blockHash('b') }]);
  });

  it('joins the text blocks of a block prompt with a newline', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt([
          { type: 'text', text: 'part one' },
          { type: 'image', source: {} },
          { type: 'text', text: 'part two' },
        ]),
        attachment('UserPromptSubmit', ['b']),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('part one\npart two'), blockHash: blockHash('b') }]);
  });

  it('pairs an attachment with a queued prompt', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('first'),
        { type: 'attachment', attachment: { type: 'queued_command', prompt: 'queued prompt' } },
        attachment('UserPromptSubmit', ['b']),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('queued prompt'), blockHash: blockHash('b') }]);
  });

  it('skips lines that are not JSON objects', () => {
    const pairs = seenBlockHashes(NOT_JSON + jsonl([], prompt('p'), attachment('UserPromptSubmit', ['b'])));
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('b') }]);
  });

  it('gives nothing for an empty transcript', () => {
    expect(seenBlockHashes('')).toEqual([]);
  });

  it('matches the ledger block hash for an image prompt whose saved text differs from the hook prompt', () => {
    const BLOCK = '## Memory\n- a rule the agent was sent\n';
    const rec = createDeliveryRecorder({
      now: new Date('2026-11-30T00:00:00Z'),
      // SAFETY: takeEvent builds the row from the payload and never calls the ledger.
      ledger: {} as Ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({
        session_id: 's1',
        prompt: '[Image #1] what is in this screenshot',
        hook_event_name: 'UserPromptSubmit',
      }),
    });
    rec.delivered({ state: 'sent', emittedText: BLOCK });
    const event = rec.takeEvent();
    expect(event).not.toBeNull();

    const pairs = seenBlockHashes(
      jsonl(
        prompt([
          { type: 'text', text: 'what is in this screenshot' },
          { type: 'image', source: {} },
        ]),
        attachment('UserPromptSubmit', [BLOCK]),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('what is in this screenshot'), blockHash: event!.emittedHash }]);
    expect(pairs[0].promptHash).not.toBe(event!.promptHash);
    expect(event!.emittedHash).not.toBeNull();
  });

  it('matches the hashes the delivery ledger stores for the same prompt and block text', () => {
    const PROMPT = '  how should the rollback plan work?\nthen answer  ';
    const BLOCK = '## Memory\n- a rule the agent was sent\n';
    const rec = createDeliveryRecorder({
      now: new Date('2026-11-30T00:00:00Z'),
      // SAFETY: takeEvent builds the row from the payload and never calls the ledger.
      ledger: {} as Ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({
        session_id: 's1',
        prompt: PROMPT,
        hook_event_name: 'UserPromptSubmit',
      }),
    });
    rec.delivered({ state: 'sent', emittedText: BLOCK });
    const event = rec.takeEvent();
    expect(event).not.toBeNull();

    const pairs = seenBlockHashes(jsonl(prompt(PROMPT), attachment('UserPromptSubmit', [BLOCK])));
    expect(pairs).toEqual([{ promptHash: event!.promptHash, blockHash: event!.emittedHash }]);
    expect(event!.promptHash).not.toBeNull();
    expect(event!.emittedHash).not.toBeNull();
  });
});

describe('the shared transcript fixture', () => {
  it('holds every transcript under the size cap this suite reads, for the line feeder test', () => {
    const shared = new Set(SESSION_LINK_TRANSCRIPTS);
    const missing = sessionLinkInputs.filter((t) => t.length < SHARED_TRANSCRIPT_MAX_CHARS && !shared.has(t));
    expect(missing).toEqual([]);
  });
});
