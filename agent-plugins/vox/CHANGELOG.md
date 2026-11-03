# @agtvox/plugin

## 0.2.0

### Minor Changes

- [`ca43d0e`](https://github.com/mike-north/agentvox/commit/ca43d0ea016726e600e1f412fb4a5e917ff54d7d) Thanks [@mike-north](https://github.com/mike-north)! - While the bridge is bound to this session, the plugin now picks up spoken requests and submits each one as your turn, so a request starts work even when the session is idle, in the desktop app as well as the terminal. A new UserPromptSubmit hook tells the bridge when a spoken request entered the session. If the engine refuses a request, the plugin reports it, and the voice agent tells you instead of waiting.

- [`e376fac`](https://github.com/mike-north/agentvox/commit/e376fac322a268d53fe5ec447320ee5cd2ec8648) Thanks [@mike-north](https://github.com/mike-north)! - The spoken-request line shows whoever is on the call ("🎙 Ada said: ", or "🎙 You said: " when the call carries no name) instead of a fixed name, and the voice etiquette skill and `/vox:voice` refer to "the user". `/vox:voice` names you in the page it opens when `VOX_USER_NAME` is set.

### Patch Changes

- [`99e6bb3`](https://github.com/mike-north/agentvox/commit/99e6bb34a95e24ab05e2c728d289fb52d39eb11e) Thanks [@mike-north](https://github.com/mike-north)! - The voice band above the prompt now uses icons: a green phone while a call is up, a turning wheel while Claude works on a request, a globe to open the companion page, and a red phone to hang up.
