---
"@agtvox/plugin": minor
"agentvox": minor
---

Rename the plugin to `agentvox` and register `/vox` as a global command, with `/agentvox:vox`
available when the shortcut is already taken. The former `/vox:voice` command becomes `/vox`
or `/agentvox:vox`; the phone-link command becomes `/agentvox:link`, with no global link shortcut.
Only a directly typed phone-link command can mint, including through Remote Control.

Replace an existing `vox@agentvox` installation:

```bash
claude plugin uninstall vox@agentvox -s user
claude plugin marketplace update agentvox
claude plugin install agentvox@agentvox -s user
```

Use `-s project` or `-s local` in both plugin commands if that was the installation scope, then
restart your Claude Code sessions. Updating the marketplace leaves the old identity enabled but
unavailable, with the error `Plugin vox not found in marketplace agentvox`. Uninstalling it
removes that stale registration; installing the new identity restores the commands.

The marketplace also supports native Codex installation; voice sessions still require Claude Code.
