import { createReadStream } from 'node:fs';

export async function* jsonlLines(file: string): AsyncGenerator<string> {
  let pending: string[] = [];
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    const text = String(chunk);
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      pending.push(text.slice(start, end));
      yield pending.join('');
      pending = [];
      start = end + 1;
    }
    pending.push(text.slice(start));
  }
  const last = pending.join('');
  if (last !== '') yield last;
}
