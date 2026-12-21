### Security

- **The Board trusts the Tailscale login only on requests that came through `tailscale serve`.** In Tailscale mode, a program on the same computer could call the dashboard port directly with the tailnet name as `Host` and your login in `Tailscale-User-Login`, and get the full board with write access. The dashboard now makes a secret path (32 hex characters, kept in `dashboard.serve-secret`, owner-only, reused on restart) and prints the exact command to run: `tailscale serve --bg http://127.0.0.1:<port>/<secret>`. A request for the tailnet name without that path first gets a 403. Run the printed command again if you shared the port the old way.

### Known limits

- Use Tailscale mode only on a computer where you are the only user. Another account on the same computer can read the serve secret with `tailscale serve status`, or open the `ts.net` address from this computer and be treated as you.
