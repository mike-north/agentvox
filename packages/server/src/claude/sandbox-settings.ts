/** Claude Code configuration shared by the doctor and the shell diagnostic. */
/**
 * The Claude Code settings that exempt the supported terminal commands from the sandbox, with
 * allow rules that keep the say and ready exemptions from prompting. The CLI snippet is generated from this
 * value. The READMEs and the voice-etiquette skill show the same settings.
 */
export const SANDBOX_EXCLUDED_COMMANDS: readonly string[] = ["vox say *", "vox doctor", "vox ready"];
export const SANDBOX_SAY_ALLOW_RULE = "Bash(vox say:*)";
function jsonList(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}
const SANDBOX_EXCLUSIONS_FIELD = `"excludedCommands": ${jsonList(SANDBOX_EXCLUDED_COMMANDS)}`;

export const SANDBOX_SETTINGS =
  `{"sandbox": {${SANDBOX_EXCLUSIONS_FIELD}}, "permissions": {"allow": ${jsonList([SANDBOX_SAY_ALLOW_RULE, "Bash(vox ready:*)"])}}}`;
