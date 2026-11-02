/** What the band knows about the voice bridge, refreshed by polling its `/api/state`. */
export type VoiceStatus = {
  /** Whether `GET /api/state` answered at all. */
  reachable: boolean;
  /** Label of the Claude Code session the bridge is bound to, if any. */
  boundLabel: string | null;
  /** Whether the bound session is this one (by session id). */
  boundHere: boolean;
  /** Whether a GPT-Live voice call is up. */
  voiceConnected: boolean;
  /** Whether the terminal has muted the microphone. */
  muted: boolean;
  /** Whether a spoken request is being worked on. */
  working: boolean;
  /** Tool awaiting a permission answer, if any. */
  pendingTool: string | null;
  /** Relay session code when the bridge runs with --relay, formatted ABCD-EFGH. */
  relayCode: string | null;
};

declare module "claude-code" {
  interface PluginState {
    "voice-claude": {
      status: VoiceStatus | null;
      /**
       * Wall-clock ms until which the band shows even before a call is up: set when the voice
       * command runs so the bar appears while the page opens and connects; cleared once the
       * call is live, on Disconnect, or when it expires.
       */
      armedUntil: number | null;
    };
  }
}
