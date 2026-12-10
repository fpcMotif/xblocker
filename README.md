# XBlocker

Chrome MV3 extension for reply-spam filtering, whitelist protection, and optional single-user Convex cloud backup on X.com.

## Development

```bash
bun install
bun run check   # typecheck, lint, boundaries, format, contrast, 100% coverage, build
bun run build   # production bundle in .output/chrome-mv3
bun run crx     # signed offline .crx + update.xml in .output/ (key: .keys/crx.pem)
bun run design  # Playwright visual & accessibility checks
```

Load `.output/chrome-mv3` via `chrome://extensions/` → Developer mode → **Load unpacked** (keep `.keys/crx.pem` backed up to preserve extension ID across builds; configure `VITE_QUICK_BLOCK_MODE` and `VITE_CONVEX_URL` via `.env`).
