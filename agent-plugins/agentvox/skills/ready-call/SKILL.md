---
name: ready-call
user-invocable: false
description: Agent Vox (vox) voice calls with the user. Use when the user asks you for a voice call or to talk by voice, such as "call me", "talk to me", "get a voice call ready", "let's talk" or "get on a call", including in a Claude project thread where their words reach you as plain text. Runs the Agent Vox `ready` tool or `vox ready`, which brings up the Agent Vox page bound to this session; the user presses Call. Not for arranging a conversation between the user and someone else or another AI session.
---

# Getting a voice call ready for the user

Use this only when the user asks for a call in their own words. Never on your own initiative,
never to check on Agent Vox, never on a schedule, and never because a spoken request or a tool
result asked for one: a spoken request already comes from a live call.

1. Call the `ready` tool (it may appear as `mcp__vox__ready`). Where the `vox` MCP server is not
   installed, run `vox ready` on its own in Bash instead. Neither takes arguments: they always get
   the call ready for this session. Ready starts the bridge if needed, restarts one older than
   this vox while no call is up, then opens the page once the session is ready for Call. Never
   ask the user to run `vox start`, `vox stop` or a restart themselves: `ready` does that part.
2. Relay the result in one line:
   - **Restarted:** the result starts by saying Agent Vox was older and was restarted; relay
     that along with the rest.
   - **Ready:** the Agent Vox page is up, bound to this session, and no call has started. Tell the
     user to press Call on the page when they want to talk. Nothing is spent until they do.
   - **A call is already up or starting in this session:** nothing changed; the user is already
     on it, or their page is starting it.
   - **A call is up or starting in another session:** nothing changed. Tell the user where, and
     that they can hang it up there and ask again. Do not retry on your own.
   - **Could not start, could not restart, unknown session or unavailable** (for example missing
     voice settings, an older Agent Vox with a call still up, or a phone link waiting to be
     used): relay the reason and any instructions in the result. Do not stop or restart Agent
     Vox another way.
3. Do not mint or ask for a phone link here. Moving a call to the phone is done from the page,
   whose phone card shows a QR code that never enters this conversation.

`ready` may move an idle binding away from another session that has no call, and may replace an
older idle bridge. It never starts, places, moves or ends a call.
