# Hippo + Claude chat, Grok Bot, Muse and other chat apps

An app that runs in the cloud can use the memory on your PC, when it takes the address of a remote MCP server and a key. One command connects it.

Muse Code, Grok Build, Junie and Antigravity run on your machine and need none of this; see [Agents on your machine](#agents-on-your-machine).

## Connect an app

1. Install [Tailscale](https://tailscale.com/download) and sign in. It is the way in from the internet. With an https address of your own, skip this step.
2. Run the command with the name of the app: `claude`, `grok-bot`, `muse`, or a short name of your own for any other app.

```bash
hippo connect claude
hippo connect claude --project ~/my-shop              # it may read this project
hippo connect claude --url https://pc.example.com     # your own address
```

3. Do the steps that it prints. The key is shown once.

The first time, Tailscale can print a link where you allow Funnel. If a run stops halfway, run the same command again. Your own address must lead to the `http://127.0.0.1:<port>` that the command prints.

For any other app, open its settings for a remote MCP server (HTTP). Enter the address, and the header `Authorization: Bearer <key>`. A field for an API key or a bearer token takes the key alone. Then put the line that hippo prints into the instructions of the app, so that it looks in hippo each time. The help pages of Mistral Vibe, Manus, Perplexity, Poke and Notion custom agents (Business and Enterprise) say that they take an address and a key. None of these five was tried with hippo.

## What the app can see

- It reads the notes that chat apps saved, and nothing else until you pick a project.
- A picked project gives it every open note of that project. A later `--project` replaces the earlier picks. Private notes, notes from Slack or GitHub, notes that came by `hippo import`, copies from another project, and what hippo took from your sessions or merged by itself stay hidden. Lessons that hippo learned from Git and the notes of your coding agent for that project are shown.
- A note that came by `hippo import` stays hidden, since a file does not say which of its notes were private. To move a project to another PC, copy its `.hippo` folder: then the app reads your notes there too.
- hippo merges notes that say nearly the same, and the notes it merged fade sooner. The app does not read the merged note, so in time it can know less of that project than your PC does.
- A note that a coding tool saved in your home store is not shown.
- When you correct an app's note on the PC, the app no longer finds that note. Tell the app the new fact.
- On the PC, `hippo recall` and the text that hippo gives a coding tool at the start can show a chat app's note in every project. It is marked as outside text.
- The app sends what it reads to its maker.

## Good to know

- The PC must be on. The connection comes back after a restart, on Windows once you sign in. After an update of hippo, restart the PC, so that the connection runs the new version.
- `hippo connect <name> --off` ends the key at once. The last one also closes Funnel. For a new key, connect the app again.
- To go from your own address to Tailscale, end each app with `--off`, then connect it again without `--url`. An app needs the new address when it changes.
- hippo does not touch Tailscale when its port 443 is in use for something else.
- When an app cannot reach hippo while the PC is on, run the same command again. Do not leave another program on the port that hippo uses (6791, or the port in `connect.json`): Tailscale leads to that port.
- Not tried yet with a real account: Claude, Grok Bot, Muse and Tailscale Funnel. The tests use stand-ins for them.

## By hand

This way gives the app a key for the whole store of one project, over `hippo serve` and a tunnel of your own.

1. In the project folder, start the server. The two variables let hippo tell the callers behind a Cloudflare tunnel apart. In PowerShell, set them with `$env:NAME = 'value'` first.

   ```bash
   HIPPO_CLIENT_IP_HEADER=cf-connecting-ip HIPPO_TRUSTED_PROXIES=127.0.0.1,::1 hippo serve
   ```

2. In a second terminal, make a key: `hippo auth create --label my-app`. It is shown once.
3. Open an HTTPS tunnel to `http://127.0.0.1:6789`, for example with [a quick tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/): `cloudflared tunnel --url http://127.0.0.1:6789`. Its address changes at each start.
4. Give the app `https://<tunnel host>/mcp` and the header `Authorization: Bearer <key>`. Enter the key only in a header field or a secure prompt, never in a chat.
5. To end it, stop both programs, then run `hippo auth list` and `hippo auth revoke <key_id>`.

## Agents on your machine

Muse Code, Grok Build, Junie and Antigravity read a local MCP config file. They need no tunnel and no key. `hippo init` writes the `hippo` entry when the host's folder exists. To write it for one host:

```bash
hippo hook install muse-code
hippo hook install grok-build
hippo hook install junie
hippo hook install antigravity
```

`hippo hook uninstall <name>` removes the entry. The README section [What hippo init changes](../README.md#what-hippo-init-changes) lists the file each host gets.
