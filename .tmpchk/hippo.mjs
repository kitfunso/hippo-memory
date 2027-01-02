// The real command line of a built checkout, in this process, on a store of its own.
import fs from 'node:fs';
import path from 'node:path';
export async function open(build, root) {
  const { runCli } = await import(`${build}/dist/bundle/cli.js`);
  for (const d of ['home', 'work']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const config = path.join(root, 'work/.hippo/config.json');
  const hippo = async (args, { now, readOnly = false } = {}) => {
    Object.assign(process.env, { HOME: `${root}/home`, HIPPO_HOME: `${root}/home/.hippo`, HIPPO_SKIP_SCHEDULE: '1', TZ: 'UTC' });
    if (now) process.env.HIPPO_FAKE_NOW = now;
    if (readOnly) process.env.HIPPO_READ_ONLY = '1'; else delete process.env.HIPPO_READ_ONLY;
    process.chdir(`${root}/work`);
    const out = [], err = [], keep = [console.log, console.error, process.stderr.write, process.stdout.write];
    console.log = (...a) => out.push(a.join(' ') + '\n'); console.error = (...a) => err.push(a.join(' '));
    process.stderr.write = (s) => { err.push(String(s)); return true; }; process.stdout.write = (s) => { out.push(String(s)); return true; };
    process.exitCode = 0;
    try { await runCli(['node', 'hippo', ...args]); } finally { [console.log, console.error, process.stderr.write, process.stdout.write] = keep; }
    const code = process.exitCode || 0; process.exitCode = 0;
    if (code) throw new Error(`hippo ${args[0]} ${code}: ${err.join('').slice(0, 400)}`);
    return { out: out.join(''), err: err.join('') };
  };
  const set = (o) => fs.writeFileSync(config, JSON.stringify({ ...(fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : {}), ...o }));
  return { hippo, set };
}
