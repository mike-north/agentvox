# S3 Mailbox Remote Pages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a phone join a voice call by opening one disposable link whose only infrastructure is a private S3 bucket, and delete the hosted relay.

**Architecture:** The laptop bridge mints a per-call AES-GCM key, uploads a self-contained copy of the companion page under `calls/<id>/`, presigns PUT/GET URLs for an `offer` and an `answer` object, and puts key + phone-side URLs in the link's fragment. The phone page seals its SDP offer into the bucket; the laptop polls, opens the GPT-Live session with its own API key, seals the answer back; from then on the call is browser ⇄ OpenAI over WebRTC and laptop ⇄ OpenAI over the sideband, exactly as a local call. One isomorphic crypto/link module serves Node and the browser.

**Tech Stack:** TypeScript (strict), Node 24 WebCrypto, `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (3.1161.0), esbuild, vitest, zod.

**Spec:** `docs/superpowers/specs/2026-11-01-mailbox-remote-design.md`

## Global Constraints

- Node `>=24`; pnpm workspace; `pnpm check` (tsc for server and web, eslint strict-type-checked) and `pnpm test` must pass after every task.
- Commits: `git commit --author "<maintainer name and email>"`, no AI attribution trailers, never `git -C`. Never stage `packages/server/public/main.js` (gitignored).
- A PreToolUse hook rejects `find`; use `rg --files`.
- Constants (spec): `MAILBOX_URL_TTL_MS = 15 * 60_000`, `OFFER_POLL_MS = 1000`, `ANSWER_POLL_MS = 1000`, `ANSWER_WAIT_MS = 60_000`; objects live under `calls/<id>/` with names `index.html`, `offer`, `answer`; fragment key `m`, version `1`; AAD `"<id>/offer"` and `"<id>/answer"`; body = 12-byte nonce ‖ ciphertext ‖ 16-byte tag; PUT `Content-Type: application/octet-stream` for blobs and `text/html; charset=utf-8` for the page.
- Env: `VOICE_CLAUDE_MAILBOX_BUCKET`, `AWS_REGION`; credentials from the SDK default chain; never log or print them.
- Every exported abstraction carries a doc comment explaining what it is for (durable intent, not narration).
- Wording the spec fixes: expired PUT → "This link has expired; ask the laptop for a fresh one."; answer timeout → "The laptop did not answer; it may be asleep, restarted, or the link is stale."; busy → "The laptop is on another call."

## Review Focus

1. A fragment that decodes but has the wrong version or a key of the wrong length: the page must refuse to start, not PUT garbage. (Task 2 test.)
2. An offer object whose AAD/key do not match (garbage from a leaked URL): the laptop must keep polling, not stop or crash. (Task 4 test.)
3. The phone opens the link twice (two offers before the answer is read): the laptop answers only the first and ignores the second. (Task 4 test.)
4. A phone that loads the page after the credential-shortened TTL: the PUT returns 403 and the page shows the expired wording. (Task 6 test.)
5. Minting while a call is live must be refused with 409, and an offer arriving while a call is live must get a sealed `{ error: "busy" }`. (Tasks 4 and 5 tests.)

---

### Task 1: Isomorphic sealing primitives

**Files:**

- Create: `packages/server/src/mailbox/crypto.ts`
- Test: `packages/server/test/mailbox/crypto.test.ts`

**Interfaces:**

- Produces:
  - `export function toBase64Url(bytes: Uint8Array): string`
  - `export function fromBase64Url(text: string): Uint8Array` (throws on non-base64url input)
  - `export function newKey(): Uint8Array` (32 random bytes)
  - `export function newMailboxId(): string` (16 random bytes, base64url, 22 chars)
  - `export async function seal(key: Uint8Array, aad: string, plaintext: string): Promise<Uint8Array>`
  - `export async function open(key: Uint8Array, aad: string, body: Uint8Array): Promise<string>` (throws on tamper or wrong AAD)
  - `export const NONCE_BYTES = 12`, `export const KEY_BYTES = 32`
- Uses only `globalThis.crypto` (WebCrypto) so the same file builds under `src/tsconfig.build.json` (Node) and `src/web/tsconfig.json` (DOM lib).

- [ ] **Step 1: Write the failing tests**

```ts
// crypto.test.ts (header @see https://www.w3.org/TR/WebCryptoAPI/ and NIST SP 800-38D)
it("round-trips text under the same key and aad", async () => {
  const key = newKey();
  const body = await seal(key, "abc/offer", '{"sdp":"v=0\\r\\n"}');
  expect(body.length).toBe(NONCE_BYTES + 16 + 16); // 16 bytes plaintext + 16 tag
  expect(await open(key, "abc/offer", body)).toBe('{"sdp":"v=0\\r\\n"}');
});
it("rejects a different aad (offer replayed as answer)", ...) // expect(open(key, "abc/answer", body)).rejects.toThrow()
it("rejects a flipped byte", ...)
it("rejects a key of the wrong length", ...) // seal(new Uint8Array(16), ...) rejects
it("base64url has no padding and round-trips", ...) // toBase64Url(new Uint8Array([251,255])) === "-_8"
it("newMailboxId is 22 chars of base64url", ...)
```

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm --filter voice-claude exec vitest run test/mailbox/crypto.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `crypto.ts`** with `crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"|"decrypt"])` and `{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) }`; the nonce is prefixed to the WebCrypto output (which already ends in the tag).

- [ ] **Step 4: Run tests, then `pnpm --filter voice-claude check`** — both pass (the web tsconfig must type-check this file too: add nothing Node-specific).

- [ ] **Step 5: Commit** `feat(mailbox): AES-GCM sealing shared by bridge and page`

---

### Task 2: Mailbox link format

**Files:**

- Create: `packages/server/src/mailbox/link.ts`
- Test: `packages/server/test/mailbox/link.test.ts`

**Interfaces:**

- Produces:
  - `export const FRAGMENT_PARAM = "m"`, `export const LINK_VERSION = 1`
  - `export interface MailboxLink { readonly v: 1; readonly id: string; readonly key: Uint8Array; readonly offerPutUrl: string; readonly answerGetUrl: string }`
  - `export function encodeLink(pageUrl: string, link: MailboxLink): string` → `${pageUrl}#m=<base64url(JSON{v,id,key:base64url,offer,answer})>`
  - `export function decodeLink(hash: string): MailboxLink | null` (takes `location.hash` including `#`; null for absent/invalid/wrong version/wrong key length/non-https URLs)
  - `export function offerAad(id: string): string` (`${id}/offer`), `export function answerAad(id: string): string`
  - `export const OFFER_SCHEMA = z.object({ sdp: z.string().min(1), clientId: z.string().min(1).max(128) })`
  - `export const ANSWER_SCHEMA = z.union([z.object({ sdp: z.string().min(1) }), z.object({ error: z.literal("busy") })])`

- [ ] **Step 1: Failing tests**: round trip; `decodeLink("")` null; `decodeLink("#m=notjson")` null; wrong `v` null; key of 16 bytes null; `offer` URL `http://` (not https) null; `encodeLink` keeps an existing `?` query intact and emits exactly one `#`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** with a zod schema for the JSON; JSON is UTF-8 then base64url via Task 1 helpers.
- [ ] **Step 4: Tests + `pnpm --filter voice-claude check` pass.**
- [ ] **Step 5: Commit** `feat(mailbox): link fragment format`

---

### Task 3: S3 store boundary

**Files:**

- Create: `packages/server/src/mailbox/s3-store.ts`
- Modify: `packages/server/package.json` (add `@aws-sdk/client-s3@^3.1161.0`, `@aws-sdk/s3-request-presigner@^3.1161.0`), run `pnpm install`
- Test: `packages/server/test/mailbox/s3-store.test.ts` (the `fakeStore` helper lives in `packages/server/test/mailbox/fake-store.ts`, exported for Task 4)

**Interfaces:**

- Produces:
  - `export interface MailboxStore { putObject(key: string, body: Uint8Array, contentType: string): Promise<void>; getObject(key: string): Promise<Uint8Array | null>; presign(method: "GET" | "PUT", key: string, ttlMs: number, contentType?: string): Promise<string>; credentialExpiry(): Promise<Date | null> }`
  - `export interface S3StoreOptions { readonly bucket: string; readonly region: string }`
  - `export function createS3Store(opts: S3StoreOptions): MailboxStore` (real SDK; `getObject` maps `NoSuchKey`/404 to null; `credentialExpiry` resolves the client's credential provider once and returns its `expiration ?? null`)
  - `export function storeFromEnv(env: NodeJS.ProcessEnv): S3StoreOptions | null` (null unless `VOICE_CLAUDE_MAILBOX_BUCKET` and `AWS_REGION` are both non-empty)
  - Test helper `fakeStore(): { store: MailboxStore; objects: Map<string, Uint8Array>; presigned: string[] }` where `presign` returns `https://fake.s3/${key}?m=${method}&ttl=${ttlMs}`.

- [ ] **Step 1: Failing tests** for `storeFromEnv` (both set → options; either missing/empty → null) and for `fakeStore` round trip (put then get; get missing → null).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** `createS3Store` is a thin wrapper: `new S3Client({ region })`, `PutObjectCommand`/`GetObjectCommand`, `getSignedUrl(client, command, { expiresIn: Math.floor(ttlMs / 1000) })`; PUT presigns include `ContentType` so the signed header matches what the page sends. No unit test drives the real SDK.
- [ ] **Step 4: Tests + check pass.**
- [ ] **Step 5: Commit** `feat(mailbox): S3 store boundary and env configuration`

---

### Task 4: MailboxService (laptop side)

**Files:**

- Create: `packages/server/src/mailbox/mailbox.ts`
- Test: `packages/server/test/mailbox/mailbox.test.ts` (uses `fake-store.ts`, `vi.useFakeTimers()` with `vi.setSystemTime(new Date("2026-11-01T10:00:00.000Z"))`)

**Interfaces:**

- Consumes: Tasks 1–3.
- Produces:
  - `export const MAILBOX_URL_TTL_MS = 15 * 60_000; export const OFFER_POLL_MS = 1000;`
  - `export interface MailboxServiceOptions { readonly store: MailboxStore; readonly pageHtml: () => Promise<Uint8Array>; readonly answerOffer: (sdp: string, clientId: string) => Promise<string>; readonly isCallLive: () => boolean; readonly onChanged?: () => void; readonly log?: (level: "info"|"warn"|"error", message: string) => void; readonly now?: () => number }`
  - `export interface MintedLink { readonly id: string; readonly link: string; readonly expiresAt: string }`
  - `export interface MailboxStatus { readonly pending: { readonly id: string; readonly link: string; readonly expiresAt: string } | null; readonly remoteLive: boolean }`
  - `export class MailboxBusyError extends Error` (mint while a call is live)
  - `export class MailboxService { constructor(opts); mint(): Promise<MintedLink>; status(): MailboxStatus; stop(): void }`
- Behaviour: `mint` throws `MailboxBusyError` when `isCallLive()`; cancels any previous pending mailbox; computes TTL = min(`MAILBOX_URL_TTL_MS`, credential expiry − now) and logs a warning when shortened; uploads `pageHtml()` to `calls/<id>/index.html`; presigns the five URLs; encodes the link with Task 2; starts a `setInterval(OFFER_POLL_MS)` poll (unref'd) that stops at expiry. On an object: `open` with `offerAad(id)`; failure → log warn, keep polling. Parse `OFFER_SCHEMA`; failure → warn, keep polling. If `isCallLive()` → seal `{error:"busy"}` to `answer`, stop. Else `answerOffer` → seal `{sdp}` to `answer`, set `remoteLive = true`, stop. Any later object is never read because the poll stopped. `remoteLive` returns to false when the server calls `status()` after the call ended; expose `noteCallEnded(): void` for that.

- [ ] **Step 1: Failing tests** (each one `it`): mint uploads `calls/<id>/index.html` with the page bytes and `text/html; charset=utf-8`; the link decodes (Task 2) to the fake offer PUT and answer GET URLs with `ttl=900000`; TTL is shortened to the credential expiry (store stub returning now + 5 min → `ttl=300000`, `expiresAt` 10:05:00Z); mint while `isCallLive` → rejects `MailboxBusyError`; a second mint replaces the first (`status().pending.id` changes, first poll no longer reads its offer); after a sealed offer appears, advancing 1 s calls `answerOffer("v=0\r\n", "client-1")` and the `answer` object opens to `{sdp:"answer"}`; garbage offer keeps polling (advance 1 s, put a valid offer, advance 1 s, answered); a second offer after the answer is ignored (`answerOffer` called once); live call at offer time → answer opens to `{error:"busy"}`; after `MAILBOX_URL_TTL_MS` with no offer the poll stops (`status().pending` null).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `mailbox.ts`.**
- [ ] **Step 4: Tests + check pass.**
- [ ] **Step 5: Commit** `feat(mailbox): mint links and answer sealed offers`

---

### Task 5: Bridge integration and relay removal

**Files:**

- Modify: `packages/server/src/core/contracts.ts` (replace `relay: RelayStatus | null` with `mailbox: MailboxStatus | null`; delete `RelayStatus`)
- Modify: `packages/server/src/config.ts` (`relayUrl` → `mailbox: S3StoreOptions | null`)
- Modify: `packages/server/src/cli.ts` (drop `--relay`; `mailbox: storeFromEnv(process.env)`; log "remote links: enabled (bucket <name>)" or "remote links: off (set VOICE_CLAUDE_MAILBOX_BUCKET and AWS_REGION)")
- Modify: `packages/server/src/http/api.ts` (add `MAILBOX_LINK_PATH = "/api/mailbox/link"`, POST, local-only, deps `mintMailboxLink: () => Promise<MintedLink>`; 409 `{ error: "a call is live" }` on `MailboxBusyError`, 503 `{ error: "remote links are not configured" }` when deps return `null`; delete `handleRelayRequest` and `ApiResult`'s relay mention)
- Modify: `packages/server/src/server.ts` (own `#mailbox: MailboxService | null` built from `config.mailbox` with `pageHtml` reading `join(publicDir, "remote.html")`, `answerOffer: (sdp, clientId) => this.createVoiceSession(sdp, `mailbox:${clientId}`)`; `#pageGone` ignores owners starting with `mailbox:`; `live.on("closed")` calls `#mailbox?.noteCallEnded()`; status `mailbox`; delete `#relay`, `#relayStatus`, `#broadcast`'s relay mirror, `relay` getter, `handleRelayRequest` wiring)
- Delete: `packages/relay/` (whole package), `packages/server/src/relay/`, `packages/server/test/relay/`, `packages/server/vitest.config.ts` alias, `@voice-claude/relay` dependency, then `pnpm install`
- Test: `packages/server/test/http/api.test.ts` (new route; `relay` → `mailbox: null` in `STATUS`)

**Interfaces:**

- Consumes: Task 4's `MailboxService`, `MintedLink`, `MailboxStatus`, `MailboxBusyError`; Task 3's `storeFromEnv`.
- Produces: `ServerStatus.mailbox: MailboxStatus | null`; route `POST /api/mailbox/link` → `200 { id, link, expiresAt }`.

- [ ] **Step 1: Failing API tests**: POST `/api/mailbox/link` → 200 with the dep's `MintedLink`; dep throws `MailboxBusyError` → 409; dep is null → 503; cross-origin `Origin: https://evil.example` → 403; `GET /api/relay` → 404.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement the modifications and deletions above.** `rg -n "relay" packages/server/src packages/server/test README.md` must list only the design docs afterwards (README is Task 8).
- [ ] **Step 4: `pnpm install && pnpm build && pnpm check && pnpm test` pass** (web build may warn about `relay-transport` until Task 6; if `main.ts` fails to type-check because `status.relay` is gone, make the minimal edit there: delete `renderRelay` and the three relay element lookups, keep everything else for Task 6).
- [ ] **Step 5: Commit** in two commits: `feat(mailbox): mint remote links from the bridge` (new code) and `chore: remove the hosted relay` (deletions).

---

### Task 6: Page-side mailbox transport

**Files:**

- Rename: `packages/server/src/web/relay-transport.ts` → `packages/server/src/web/transport.ts`; test `test/web/relay-transport.test.ts` → `test/web/transport.test.ts`
- Create: `packages/server/src/web/mailbox-transport.ts`
- Modify: `packages/server/src/web/voice-client.ts` (constructor takes `exchange: SdpExchange` instead of `Transport`)
- Test: `packages/server/test/web/mailbox-transport.test.ts`

**Interfaces:**

- Consumes: Tasks 1–2 (`seal`, `open`, `decodeLink`, `offerAad`, `answerAad`, `OFFER_SCHEMA`, `ANSWER_SCHEMA`).
- Produces:
  - `export type SdpExchange = (sdp: string, clientId: string) => Promise<{ sdp: string }>` (in `transport.ts`)
  - `export interface Transport { readonly mode: "local" | "mailbox"; readonly clientId: string; readonly exchange: SdpExchange; readonly fetch: ((path: string, init?: RequestInit) => Promise<Response>) | null; readonly eventsUrl: string | null }`
  - `export function localTransport(clientId?: string): Transport` (exchange posts `/api/session` as today)
  - `export function resolveTransport(hash: string): Transport` (mailbox when `decodeLink(hash)` is non-null; no network probe)
  - `export const ANSWER_POLL_MS = 1000; export const ANSWER_WAIT_MS = 60_000;`
  - `export class LinkExpiredError extends Error`, `export class NoAnswerError extends Error`, `export class LaptopBusyError extends Error` with the spec's wording as messages
  - `export function mailboxExchange(link: MailboxLink, fetchFn?: typeof fetch, timers?: { setTimeout; clearTimeout }): SdpExchange` (seal `{sdp, clientId}` → PUT `application/octet-stream`; 403 → `LinkExpiredError`; other non-2xx → Error with status; then GET every `ANSWER_POLL_MS` with `cache: "no-store"`, 404/403 → keep polling, 200 → `open` + `ANSWER_SCHEMA`; `{error:"busy"}` → `LaptopBusyError`; no answer by `ANSWER_WAIT_MS` → `NoAnswerError`)
  - `export function mailboxTransport(link: MailboxLink, clientId?: string): Transport` (`fetch: null`, `eventsUrl: null`)

- [ ] **Step 1: Failing tests** with an injected `fetch` fake and fake timers: PUT body opens with the laptop's key to `{sdp, clientId}`; 403 on PUT → `LinkExpiredError`; answer appears on the third poll → resolves `{sdp:"answer"}`; sealed `{error:"busy"}` → `LaptopBusyError`; nothing within 60 s → `NoAnswerError`; `resolveTransport("")` is local, `resolveTransport(validHash)` is mailbox with `fetch === null`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**; update `voice-client.ts` to call `this.#exchange(sdp, this.#clientId)` and update its existing tests if any reference the transport.
- [ ] **Step 4: Tests + `pnpm --filter voice-claude check` pass** (`main.ts` will not compile yet; Task 7 fixes it, so run only `check:typecheck` and the vitest file here and note it in the commit body).
- [ ] **Step 5: Commit** `feat(page): mailbox transport for remote pages`

---

### Task 7: Page behaviour and the self-contained remote page

**Files:**

- Modify: `packages/server/src/web/main.ts`
- Modify: `packages/server/public/index.html` (relay panel → `#remote-panel` with `<p id="remote-note">`, `<a id="remote-link">`, `<button id="remote-copy">Copy link</button>`, `<button id="remote-new">New remote link</button>`; chip `chip-relay` → `chip-remote` text "Remote link")
- Modify: `packages/server/public/style.css` (`.relay` → `.remote`; `body.mailbox` hides `#chip-session, #chip-delegation, #chip-permission, #chip-hooks, #chip-remote, section.board, #duplicate-panel, #remote-panel`)
- Create: `packages/server/scripts/build-remote.mjs` (reads `public/index.html`, inlines `public/style.css` into a `<style>` and `public/main.js` into the module `<script>`, writes `public/remote.html`); add `"build:remote": "node scripts/build-remote.mjs"` to `build` after `build:web`; add `public/remote.html` to `.gitignore` next to `main.js`
- Test: `packages/server/test/web/remote-page.test.ts` (runs the script against a temp copy and asserts the output has no `<link rel="stylesheet"` and no `src="/main.js"`, contains the CSS and JS text)

**Interfaces:**

- Consumes: Task 6's `resolveTransport`, `Transport`, error classes; Task 5's `ServerStatus.mailbox`, `MAILBOX_LINK_PATH`.

- [ ] **Step 1: Failing test for `build-remote.mjs`** as above.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** In `main.ts`: `const transport = resolveTransport(location.hash)`; in mailbox mode call `history.replaceState(null, "", location.pathname)` at once, add `body.mailbox`, skip `connectEventStream()`, skip the `/api/state` fetch and the duplicate-tab logic, skip the `pagehide` POST, start the call on load (the remote page has no autostart query), and render the voice chip from `voiceState` only. In local mode render `status.mailbox`: panel hidden when null; when `pending` is non-null show the link (`href` and text) and `expiresAt` in `remote-note`; `remote-copy` writes `navigator.clipboard.writeText(link)`; `remote-new` POSTs `MAILBOX_LINK_PATH` and logs a 409/503 error body. Map `LinkExpiredError`/`NoAnswerError`/`LaptopBusyError` messages to `voiceNote` as they come through `onError`.
- [ ] **Step 4: `pnpm build && pnpm check && pnpm test` pass**; `ls packages/server/public/remote.html` exists and `git status` shows it untracked-ignored.
- [ ] **Step 5: Commit** `feat(page): remote mode and the self-contained page the bridge uploads`

---

### Task 8: Terminal bar, docs, and setup

**Files:**

- Modify: `packages/plugin/types/index.d.ts` (`relayCode` → `remoteLink: "none" | "pending" | "joined"`)
- Modify: `packages/plugin/hooks/register.tsx` (`BridgeState.relay` → `mailbox: { pending: { link: string } | null; remoteLive: boolean } | null`; bar text ` · remote link ready` when pending, ` · remote page joined` when `remoteLive`; delete `formatCode`)
- Modify: `README.md` (replace "Hosted relay (optional)" through "Security model" with "Remote link through an S3 mailbox": env vars, IAM policy JSON with `s3:PutObject`/`s3:GetObject` on `arn:aws:s3:::<bucket>/calls/*` and `s3:GetObjectVersion` only on `arn:aws:s3:::<bucket>/calls/*/index.html` for pinned pages (bucket inspection and listing permissions follow the [setup guide](../../phone-link.md#bucket-setup)), CORS JSON allowing `GET`,`PUT`,`HEAD` from `*` with `AllowedHeaders: ["content-type"]`, lifecycle JSON expiring prefix `calls/` after 1 day, Block Public Access on, how to mint a link (local page button or `curl -X POST http://127.0.0.1:7331/api/mailbox/link`), and the security model bullets from the spec's threat model; fix the "exactly three page requests" sentence by deleting it)
- Modify: `docs/superpowers/specs/2026-10-30-voice-claude-design.md` (one line pointing relay readers to the 2026-11-01 spec)
- Modify: `packages/plugin/skills/voice-etiquette/SKILL.md` if it mentions the relay (`rg -n relay packages/plugin`)

- [ ] **Step 1: `claude plugin validate packages/plugin`** passes after the edits.
- [ ] **Step 2: `pnpm check`** (prettier on markdown/json) passes.
- [ ] **Step 3: Commit** `docs: remote links through an S3 mailbox; bar shows remote state`

---

### Task 9: Clean verification

- [ ] **Step 1:** `pnpm clean && pnpm install && pnpm build && pnpm check && pnpm test` all green.
- [ ] **Step 2:** `rg -n "relay" --glob '!docs/**' .` returns nothing outside `node_modules`/`pnpm-lock.yaml`.
- [ ] **Step 3:** Start the bridge without the env vars: log shows "remote links: off"; `POST /api/mailbox/link` → 503. (No AWS account is required for this step.)
