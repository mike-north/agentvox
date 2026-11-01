#!/usr/bin/env node
/**
 * `voice-claude-relay`: run the relay. Configuration is environment-only because the process is
 * meant for a hosting platform (Fly, Render, a VPS behind Caddy), not a laptop:
 *
 *   PORT                 listen port (default 8080)
 *   RELAY_PUBLIC_ORIGIN  https origin users open, e.g. https://voice.example.com (required)
 *   RELAY_STATIC_DIR     built companion page directory (default: ./public next to dist)
 *   RELAY_SESSION_TTL_MS registration lifetime (default 8h)
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRelayServer, DEFAULT_RELAY_OPTIONS } from "./server.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? "8080");
const publicOrigin = process.env.RELAY_PUBLIC_ORIGIN;
if (!publicOrigin) {
  console.error("RELAY_PUBLIC_ORIGIN is required (e.g. https://voice.example.com)");
  process.exit(2);
}
const staticDir = process.env.RELAY_STATIC_DIR ?? join(here, "..", "public");
const ttl = process.env.RELAY_SESSION_TTL_MS;

const relay = createRelayServer({
  ...DEFAULT_RELAY_OPTIONS,
  ...(ttl ? { sessionTtlMs: Number(ttl) } : {}),
  staticDir: existsSync(staticDir) ? staticDir : null,
  publicOrigin: publicOrigin.replace(/\/$/, ""),
  log: (line) => { console.log(`[relay] ${line}`); },
});

const bound = await relay.listen(port);
console.log(`[relay] listening on :${String(bound)} for ${publicOrigin}; static=${existsSync(staticDir) ? staticDir : "(none)"}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void relay.close().then(() => process.exit(0));
  });
}
