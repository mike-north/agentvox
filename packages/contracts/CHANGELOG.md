# @agtvox/contracts

## 0.1.0

### Minor Changes

- [#271](https://github.com/mike-north/agentvox/pull/271) [`2dab025`](https://github.com/mike-north/agentvox/commit/2dab025dc6d1b2c062d351beca2c65f2ecb78c21) Thanks [@mike-north](https://github.com/mike-north)! - Hold a shell reply the call keeps refusing and speak it to that same call once it can, so the queue no longer stalls behind it. A refusal that lasts a delivery lease now settles with the new `held-for-call` say outcome. Session end and graceful stop speak held replies and a held end notice when the call can take them, and `vox session end` says when the caller has not been told yet.

- [#237](https://github.com/mike-north/agentvox/pull/237) [`dd7b688`](https://github.com/mike-north/agentvox/commit/dd7b6885dac663bdefc3ae5d8ecfd12166824b14) Thanks [@mike-north](https://github.com/mike-north)! - Add shell agent voice sessions with a private-socket listen loop and a headless bridge launcher. The installable `voice-shell-session` skill walks Bash-capable agents through the loop.

### Patch Changes

- [#270](https://github.com/mike-north/agentvox/pull/270) [`24d369f`](https://github.com/mike-north/agentvox/commit/24d369f1962815ce53aad698950c17ae74a1948e) Thanks [@mike-north](https://github.com/mike-north)! - `vox stop` no longer cuts off the notice telling a shell agent's caller what happened to their requests. The bridge now waits while the notice is being spoken, up to thirty seconds, keeps long notices short enough to say in that time (counting only the dispositions that occurred), gives a request made during the notice time to be refused aloud, and, if the caller may have missed any of it, says so on stderr while still stopping.
