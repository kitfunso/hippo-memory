// The agent's way to the tools of its chat.
// usage: node hippo.mjs <run dir> list | node hippo.mjs <run dir> call <tool> '<json arguments>'
import { connect } from 'node:net';
import { join } from 'node:path';

const [dir, verb, name, args = '{}'] = process.argv.slice(2);
const requests = {
  list: () => ({ method: 'tools/list', params: {} }),
  call: () => ({ method: 'tools/call', params: { name, arguments: JSON.parse(args) } }),
  end: () => ({ method: 'end' }),
};
const socket = connect(join(dir, 'chat.sock'));
socket.write(`${JSON.stringify(requests[verb]())}\n`);
let text = '';
for await (const part of socket) text += part;
if (verb === 'end') {
  console.log(text.trim());
} else {
  const { result, error, instructions } = JSON.parse(text);
  if (error) console.log(`ERROR: ${error.message}`);
  else if (verb === 'list') {
    if (instructions) console.log(`${instructions}\n`);
    for (const { name: tool, description, inputSchema } of result.tools) {
      console.log(`${tool}\n${description}\narguments: ${JSON.stringify(inputSchema)}\n`);
    }
  } else {
    console.log(`${result.isError ? 'REFUSED: ' : ''}${result.content.map((c) => c.text).join('\n')}`);
  }
}
