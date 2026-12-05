<!-- Moving from older names of the Agent Vox plugin and commands. -->

# Upgrading from the `vox` plugin

If you installed the former `vox@agentvox` plugin, replace it in the same scope:

```bash
claude plugin uninstall vox@agentvox -s user
claude plugin marketplace update agentvox
claude plugin install agentvox@agentvox -s user
```

Use `-s project` or `-s local` instead of `-s user` in both plugin commands if that was your
installation scope. Restart your Claude Code sessions after replacing the plugin. Updating the
marketplace does not remove the old installation: it remains enabled but cannot load once its
marketplace entry is gone, with the error `Plugin vox not found in marketplace agentvox`.
Uninstalling it removes that stale registration; installing the new identity restores the commands.

The plugin registers `/vox` as a global command; `/agentvox:vox` remains available if another
command owns that shortcut. The former `/vox:voice` becomes `/vox` or `/agentvox:vox`, and the
