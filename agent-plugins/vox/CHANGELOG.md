# @agtvox/plugin

## 0.4.0

### Minor Changes

- [#37](https://github.com/mike-north/agentvox/pull/37) [`65dd1be`](https://github.com/mike-north/agentvox/commit/65dd1be8231c5b20e8f2fab96e259814e5ddf187) Thanks [@mike-north](https://github.com/mike-north)! - Cancel an unused phone link from its own band row: **Cancel link** on desktop and ❌ in the terminal. The phone sees a sealed cancellation notice and asks for a fresh link. If storage fails, the link remains disabled locally and the band reports that the phone could not be told.

### Patch Changes

- [#36](https://github.com/mike-north/agentvox/pull/36) [`096f5fa`](https://github.com/mike-north/agentvox/commit/096f5fac6a2e3e2deadf48bd96f3153111884407) Thanks [@mike-north](https://github.com/mike-north)! - The voice band is quieter and steadier. When nothing is wrong it shows only "📞 Begin voice call";
  while a call starts it shows a spinner and what is happening, with 🛑 at the left where it stays
  once the call is live. Controls are borderless icons (🗣️ go to the voice page, 🎙️/🔇 mute, 🛑 hang
  up), a border marks a toggle that is on, and help opens below the band instead of replacing it.
  Errors show as red lines at the bottom. A call in another session is shown faded with "Switch to
  this session", which asks first (✅/❌) and explains that only one voice call can be active.

## 0.3.1

### Patch Changes

- [#28](https://github.com/mike-north/agentvox/pull/28) [`00c6bd5`](https://github.com/mike-north/agentvox/commit/00c6bd5366b4fb4fdc07a7e07043f550b1aa2c46) Thanks [@mike-north](https://github.com/mike-north)! - The desktop voice band shows a green call badge and worded controls, while the terminal keeps its live stripe. Both use color emoji, keep help accessible, and show receipt uncertainty only for delivery observed during the current call. On older supported Claude Code engines, styled controls retain a childless form so the band remains available; desktop Hang up always carries its distinct stop emoji.

## 0.3.0

### Minor Changes

- [`9122e26`](https://github.com/mike-north/agentvox/commit/9122e268238ff5f7731c10ec5213d16e88c87e42) Thanks [@mike-north](https://github.com/mike-north)! - The voice band now reads the shared bridge state in terminal and desktop Claude Code. Its controls wait for acknowledged state, and an unbound band can bind this session only when you press Bind here.

- [#16](https://github.com/mike-north/agentvox/pull/16) [`7606aca`](https://github.com/mike-north/agentvox/commit/7606aca857d9e576d33e016c2ac3667666ee1677) Thanks [@mike-north](https://github.com/mike-north)! - The band above the prompt has one Call button, and `/vox:voice` does exactly the same thing without spending a model turn. Call starts Agent Vox if it is not running, places the call from this session and opens or raises the companion page. With a call in another session it first asks, in words, whether to hang that call up and call from here, and says so when that call is on the phone. Only a press on the band answers that question. Bind here and Open page are gone; a page button stays while a call is up here.

  The band is now glyphs and colour, shown in every session: a green dot when you can call, a phone for a call here, a different phone for a call in another session, a warning sign for a problem and a question mark when it can't tell yet. Hovering a glyph shows its words, and an always-shown help button lists, in words, what everything on the band means right now, including the reason behind any warning. When `.env` lacks a setting a call needs, Call stays on the band and the words say to add it, then press Call again. The band never says "bridge". Other sessions' bands check every two seconds while a call is up anywhere. Call and `/vox:voice` always use port 7331.

### Patch Changes

- [#21](https://github.com/mike-north/agentvox/pull/21) [`9322a8a`](https://github.com/mike-north/agentvox/commit/9322a8aa418f06e5cd72035a197ba4b93c3dd5aa) Thanks [@mike-north](https://github.com/mike-north)! - The voice band and `/vox:voice` can reach the local bridge with `curl` when Claude Code specifically refuses nonessential network traffic; the fallback ignores personal curl configuration and proxies, and desktop users with that restriction still need the companion page's Call button because plugins there cannot run processes.

  The band uses glyph buttons compatible with older Claude Code builds, adds terminal call captions and a green stripe during a live call here, and reserves spacing for wide icons and the hide toggle. Glyphs replace descriptive button names and some state colours, with words available through help; the spacing is based on terminal observations rather than a verified rendering test.

- [#7](https://github.com/mike-north/agentvox/pull/7) [`37efbf4`](https://github.com/mike-north/agentvox/commit/37efbf4d3d1e2f7083defc6b2fb26b49159a9844) Thanks [@mike-north](https://github.com/mike-north)! - The voice band shows only what you said for a spoken request that also carries the voice agent's follow-up questions, and the voice-etiquette skill tells Claude how to read those labelled lines.

- [#20](https://github.com/mike-north/agentvox/pull/20) [`e46c16b`](https://github.com/mike-north/agentvox/commit/e46c16ba482a5cd98339bb125bba1ff2a721eec1) Thanks [@mike-north](https://github.com/mike-north)! - Show a warning when a call drops, with the reason and how to call again, instead of silently returning to ready. Keep the warning in every session's band until the next call action, and leave the companion page open to explain the drop.

- [`9d80957`](https://github.com/mike-north/agentvox/commit/9d8095717128030af35e209b272444027cfa3172) Thanks [@mike-north](https://github.com/mike-north)! - The `voice-etiquette` skill no longer appears in the `/` menu: it is guidance Claude loads on spoken requests, not something to run by hand. Claude still loads it on its own.

- [#19](https://github.com/mike-north/agentvox/pull/19) [`1e18d03`](https://github.com/mike-north/agentvox/commit/1e18d03a0a46c1d140fb4b9ef57cc0248b933691) Thanks [@mike-north](https://github.com/mike-north)! - `say` and `vox say` report when no live call accepts a reply and direct the agent to answer in the terminal without retrying. Dropped replies no longer count as spoken summaries in the request log.

- [#9](https://github.com/mike-north/agentvox/pull/9) [`a919844`](https://github.com/mike-north/agentvox/commit/a919844218130ef63f27f64d2b51f719ca211765) Thanks [@mike-north](https://github.com/mike-north)! - The voice-etiquette skill now tells Claude it may speak up to six sentences, keep them short, explain a choice or question aloud instead of pointing at the terminal, and still keep code, paths, lists and long output out of speech.

## 0.2.0

### Minor Changes

- [`ca43d0e`](https://github.com/mike-north/agentvox/commit/ca43d0ea016726e600e1f412fb4a5e917ff54d7d) Thanks [@mike-north](https://github.com/mike-north)! - While the bridge is bound to this session, the plugin now picks up spoken requests and submits each one as your turn, so a request starts work even when the session is idle, in the desktop app as well as the terminal. A new UserPromptSubmit hook tells the bridge when a spoken request entered the session. If the engine refuses a request, the plugin reports it, and the voice agent tells you instead of waiting.

- [`e376fac`](https://github.com/mike-north/agentvox/commit/e376fac322a268d53fe5ec447320ee5cd2ec8648) Thanks [@mike-north](https://github.com/mike-north)! - The spoken-request line shows whoever is on the call ("🎙 Ada said: ", or "🎙 You said: " when the call carries no name) instead of a fixed name, and the voice etiquette skill and `/vox:voice` refer to "the user". `/vox:voice` names you in the page it opens when `VOX_USER_NAME` is set.

### Patch Changes

- [`99e6bb3`](https://github.com/mike-north/agentvox/commit/99e6bb34a95e24ab05e2c728d289fb52d39eb11e) Thanks [@mike-north](https://github.com/mike-north)! - The voice band above the prompt now uses icons: a green phone while a call is up, a turning wheel while Claude works on a request, a globe to open the companion page, and a red phone to hang up.
