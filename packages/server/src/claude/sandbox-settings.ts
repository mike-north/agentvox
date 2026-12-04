/** Claude Code configuration shared by the doctor and the shell diagnostic. */
/**
 * The Claude Code settings that take `vox say` and `vox doctor` out of the sandbox, with the allow
 * rule that keeps the narrow say exemption from prompting. The CLI snippet is generated from this
 * value. The READMEs and the voice-etiquette skill show the same settings.
 */
export const SANDBOX_SETTINGS =
  '{"sandbox": {"excludedCommands": ["vox say *", "vox doctor"]}, "permissions": {"allow": ["Bash(vox say:*)"]}}';
