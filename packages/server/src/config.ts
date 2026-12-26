/**
 * Runtime configuration for the Agent Vox bridge server. Values come from CLI flags and the
 * environment. It defines defaults and the voice settings required before a call can go ahead.
 */
import type { VoiceSetting } from "@agtvox/contracts";
import type { S3StoreOptions } from "./mailbox/settings.js";

/** Default TCP port for the local HTTP server (companion page, hooks, MCP tool proxy). */
export const DEFAULT_PORT = 7331;

/** Quiet time before an opted-in call pauses, at the provider's maximum of 60 seconds. */
export const STANDBY_IDLE_TIMEOUT_S = 60;

/** Standby is an explicit opt-in because notes wait for speech once a call pauses. */
export function standbyEnabledFromEnv(settings: Readonly<Record<string, string | undefined>>): boolean {
  return settings["VOX_STANDBY"] === "on";
}

/**
 * Whether a call's work brief may draw on the terminal's own work: typed prompts, tool steps and
 * questions in terminal replies. An explicit opt-in because that text was never addressed to the
 * voice service.
 */
export function briefTerminalWorkFromEnv(settings: Readonly<Record<string, string | undefined>>): boolean {
  return settings["VOX_BRIEF_TERMINAL_WORK"] === "on";
}

/** Directory where Claude Code binds per-session inbox sockets on this machine. */
export const CLAUDE_SOCKET_DIR = "/tmp/cc-socks";

export interface ServerConfig {
  readonly port: number;
  /** OpenAI API key; required to start a voice session, not to run hooks or the web page. */
  readonly openaiApiKey: string | null;
  /**
   * OpenAI project id sent as the `OpenAI-Project` header. GPT-Live session creation answers
   * `403 Voice session access denied` without it, even for a project-scoped key.
   */
  readonly openaiProjectId: string | null;
  /** GPT-Live model id. */
  readonly liveModel: string;
  /** Built-in voice name. */
  readonly voice: string;
  /** Whether an idle call may enter speech-wake standby. */
  readonly standbyEnabled: boolean;
  /** Whether the work brief a call starts with may quote work done in the terminal, beyond what was spoken. */
  readonly briefTerminalWork: boolean;
  /** Open the companion page in the default browser on start. */
  readonly openBrowser: boolean;
  /**
   * S3 bucket that carries remote-link mailboxes, or null to stay local-only. With a bucket, the
   * local page can mint a disposable link that lets a phone join the call from anywhere.
   */
  readonly mailbox: S3StoreOptions | null;
  /** Phone links are disabled because the supplied endpoint failed validation at startup. */
  readonly mailboxEndpointInvalid?: boolean;
  /** Requested continuation window for a dropped phone call, in minutes. */
  readonly phoneRejoinMinutes?: number;
  /**
   * Whether the event log records spoken text in full: what the user asked for, what Claude had
   * spoken and what the voice model said. False (`VOX_LOG_TRANSCRIPT=off`) keeps only lengths.
   */
  readonly logTranscript: boolean;
}

/**
 * The two settings a call needs from `.env` (or the shell). The bridge starts with them as
 * configured and may read them again when a call finds one missing; see
 * `AgentVoxServerOptions.rereadVoiceSettings`.
 */
export type VoiceSettings = Pick<ServerConfig, "openaiApiKey" | "openaiProjectId">;

/** The required voice settings that are absent or empty, identified by name only. */
export function missingVoiceSettings({ openaiApiKey, openaiProjectId }: VoiceSettings): VoiceSetting[] {
  const missing: VoiceSetting[] = [];
  if (openaiApiKey === null || openaiApiKey === "") missing.push("OPENAI_API_KEY");
  if (openaiProjectId === null || openaiProjectId === "") missing.push("OPENAI_PROJECT_ID");
  return missing;
}

export const DEFAULT_CONFIG: Omit<ServerConfig, "openaiApiKey" | "openaiProjectId"> = {
  port: DEFAULT_PORT,
  liveModel: "gpt-live-1.1",
  voice: "marin",
  standbyEnabled: false,
  briefTerminalWork: false,
  openBrowser: true,
  mailbox: null,
  logTranscript: true,
};
