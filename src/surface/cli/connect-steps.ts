// What `hippo connect` prints for an app. Only the table here knows an app by its name.

/** The line that makes an app look in hippo in each chat. */
const LOOK_EACH_TIME =
  'At the start of every chat, call hippo_recall with the names and words of my first message before you answer. ' +
  'hippo is newer than your own memory; when they differ, hippo is right.';

interface Steps {
  readonly title: string;
  readonly paste: (address: string, key: string) => string;
  /** Where the person puts the line above. */
  readonly place: string;
}

const STEPS = new Map<string, Steps>([
  [
    'claude',
    {
      title: 'Claude',
      paste: (
        address,
        key,
      ) => `Open https://claude.ai/customize/connectors > Add > Add custom connector.
     Name      hippo
     Address   ${address}
     Sign-in   API key, sent as "Authorization: Bearer"
     Key       ${key}   (shown once)
   If you see "Request headers" instead: name authorization, value "Bearer " and then the key.`,
      place: 'Settings > Your Claude > Instructions',
    },
  ],
  [
    'grok-bot',
    {
      title: 'Grok Bot',
      paste: (address, key) => `Open the desktop app > Connect apps > Add a custom connector.
     Name          hippo
     Type          Remote HTTPS
     Server URL    ${address}
     HTTP header   Authorization: Bearer ${key}   (shown once)
   Then choose Add plugin.`,
      place: 'the instructions of the Bot',
    },
  ],
  [
    'muse',
    {
      title: 'Muse',
      paste: (address, key) => `Send Muse this prompt:
     Build a custom integration to my hippo memory server. It is a remote MCP server over HTTP at
     ${address}. It needs an Authorization: Bearer header with an API key.
     Connect to it, list its tools, call hippo_recall to check the connection, show me the results,
     and save the integration as a reusable skill. Ask me for the key through the secure credential flow.
   When Muse asks for the key in its secure prompt, type: ${key}   (shown once)`,
      place: 'a message to Muse',
    },
  ],
]);

const general = (name: string): Steps => ({
  title: name,
  paste: (address, key) =>
    `hippo has no steps of its own for ${name}. ` +
    'These fit any app that takes the address of a remote MCP server and a key. ' +
    `Typed the wrong name? hippo connect ${name} --off
     Address   ${address}
     Header    Authorization: Bearer ${key}   (shown once)`,
  place: 'the instructions of the app',
});

interface Connected {
  readonly name: string;
  readonly address: string;
  /** Absent for an app that has one: hippo keeps no key that it could show. */
  readonly key: string | undefined;
  readonly projects: readonly string[];
}

export function connectedText({ name, address, key, projects }: Connected): string {
  const { title, paste, place } = STEPS.get(name) ?? general(name);
  const picked = projects.length > 0 ? `, and the open notes of ${projects.join(', ')}` : '';
  const steps = key
    ? `${title} can now use your hippo. Two things to do, once:

1. ${paste(address, key)}
2. So that ${title} looks in hippo each time, add this line in ${place}:
     ${LOOK_EACH_TIME}`
    : `${title} was connected before, so it keeps its key. Its address is ${address}
For a new key: hippo connect ${name} --off, then connect it again.`;
  return `${steps}

${title} can read: notes that chat apps saved${picked}.
It sends what it reads to its maker. End it with: hippo connect ${name} --off`;
}
