/** Claude Code configuration shared by the doctor and the shell diagnostic. */
/**
 * The Claude Code settings that take `vox say` and `vox doctor` out of the sandbox, with the allow
 * rule that keeps the narrow say exemption from prompting. The CLI snippet is generated from this
 * value. The READMEs and the voice-etiquette skill show the same settings.
 */
export const SANDBOX_EXCLUDED_COMMANDS: readonly string[] = ["vox say *", "vox doctor"];
const SANDBOX_ALLOWED_COMMANDS = ["Bash(vox say:*)"];
const printedExclusions = SANDBOX_EXCLUDED_COMMANDS.map((command) => JSON.stringify(command)).join(", ");

export const SANDBOX_SETTINGS =
  `{"sandbox": {"excludedCommands": [${printedExclusions}]}, "permissions": {"allow": ${JSON.stringify(SANDBOX_ALLOWED_COMMANDS)}}}`;
