# Security Policy

## Local-Only Architecture
`avatar-companion` runs strictly as a local `stdio` MCP App and lifecycle hook script inside Google Antigravity. It starts no network listeners, binds no HTTP ports, and never transmits motion files, state history, or credentials to any external server.

## Credentials & Usage Tracking
- Never bundle API keys, OAuth tokens, `.env` files, or credential caches in this repository or inside `assets/motions/`.
- Multi-CLI usage tracking (`server/usage.mjs`) invokes locally installed CLIs (`agy`, `codex`, `claude`, `omp`) directly with `shell: false` and stores only normalized quota percentages and reset timestamps in `PLUGIN_DATA/usage-cache.json`.
- Raw CLI error output, emails/account identifiers, and unparsed strings are stripped and rejected by `usage-schema.js` before caching.
- Hook summaries in `hooks/update-state.mjs` redact common secret patterns (passwords, tokens, API keys, private keys, URLs with inline credentials).

## Reporting a Vulnerability
If you find a security issue, please open a private security advisory on GitHub rather than posting details in a public issue.
