/** Claude Code configuration shared by the doctor and the shell diagnostic. */
/**
 * The Claude Code settings that take `vox say` and `vox doctor` out of the sandbox, with the allow
 * rule that keeps the narrow say exemption from prompting. The CLI snippet is generated from this
 * value. The READMEs and the voice-etiquette skill show the same settings.
 */
export const SANDBOX_EXCLUDED_COMMANDS: readonly string[] = ["vox say *", "vox doctor"];
export const SANDBOX_SAY_ALLOW_RULE = "Bash(vox say:*)";
export const SANDBOX_EXCLUSIONS_FIELD = `"excludedCommands": [${SANDBOX_EXCLUDED_COMMANDS.map((command) => JSON.stringify(command)).join(", ")}]`;

export const SANDBOX_SETTINGS =
  `{"sandbox": {${SANDBOX_EXCLUSIONS_FIELD}}, "permissions": {"allow": ${JSON.stringify([SANDBOX_SAY_ALLOW_RULE])}}}`;
