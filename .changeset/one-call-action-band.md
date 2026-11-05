---
"@agtvox/plugin": minor
---

The band above the prompt has one Call button, and `/vox:voice` does exactly the same thing without spending a model turn. Call starts Agent Vox if it is not running, places the call from this session and opens or raises the companion page. With a call in another session it first asks, in words, whether to hang that call up and call from here, and says so when that call is on the phone. Only a press on the band answers that question. Bind here and Open page are gone; a page button stays while a call is up here.

The band is now glyphs and colour, shown in every session: a green dot when you can call, a phone for a call here, a different phone for a call in another session, a warning sign for a problem and a question mark when it can't tell yet. Hovering a glyph shows its words, and an always-shown help button lists, in words, what everything on the band means right now, including the reason behind any warning. When `.env` lacks a setting a call needs, Call stays on the band and the words say to add it, then press Call again. The band never says "bridge". Other sessions' bands check every two seconds while a call is up anywhere. Call and `/vox:voice` always use port 7331.
