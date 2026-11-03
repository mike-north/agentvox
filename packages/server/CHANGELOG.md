# agentvox

## 0.2.0

### Minor Changes

- [`1a298cc`](https://github.com/mike-north/agentvox/commit/1a298cc8ba96932a8c310c452fd1ee7ae20f4893) Thanks [@mike-north](https://github.com/mike-north)! - Spoken requests now reach a session that is sitting idle, including in the Claude Code desktop app, and are never lost without anyone hearing about it. When the vox plugin is polling, the bridge hands each request to the plugin through the new `/api/requests/claim`, `/api/requests/delivered` and `/api/requests/dropped` routes, instead of posting it to the inbox socket. Each request travels by exactly one path. The bridge also listens on `/hooks/user-prompt-submit` to confirm that a request entered the session. If no confirmation comes within ten seconds of idle time, the voice agent tells you the request was not received and offers to try again.

- [`1914114`](https://github.com/mike-north/agentvox/commit/1914114d39faf7e6dd6692111236e1222168f74b) Thanks [@mike-north](https://github.com/mike-north)! - The voice agent now calls you by the name in the companion page's address (`?user=<name>`), per call, and says "the user" when there is none; the built-in default name is gone. `vox start --user <name>` and `VOX_USER_NAME` now only add `?user=<name>` to the page `vox start` opens, and a phone link minted from a named page addresses the same person. If you relied on the old default, pass `--user` or set `VOX_USER_NAME`.

- [`bd718ba`](https://github.com/mike-north/agentvox/commit/bd718ba7be89dc48296d4d66c5479a471a652206) Thanks [@mike-north](https://github.com/mike-north)! - The companion page's session icon now turns to a warning that reads "disconnected" when the bound Claude Code session exits, instead of staying "connected" until the bridge restarts, and the thinking wheel stops turning for a session that is gone. The bridge rechecks the bound session every few seconds and reports it as `sessionReachable` in `/api/state` and the page's status events.

### Patch Changes

- [`8c81eef`](https://github.com/mike-north/agentvox/commit/8c81eef78b7c4dcaeeb2d693c141c9beb9a214b0) Thanks [@mike-north](https://github.com/mike-north)! - Add a README to the npm package page.
