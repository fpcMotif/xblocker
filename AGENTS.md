# AGENTS.md

- Gate: `bun run check` (typecheck, lint, boundaries, format, APCA contrast, 100% test coverage, WXT build).
- Surfaces: Reply Rail (bulk) and Cursor Console (single reply) coexist on x.com tweet pages.
- Naming: use `Whitelist` (never `allowlist` / `safelist`).
- UI voice: concise verb + object labels, short declaratives, no exclamation marks or dead buttons; routine destructive actions use inline `Confirm?` when `confirmDestructiveActions` is on.
- Unverified in CI: live x.com endpoints and Convex (single-owner, no auth).
