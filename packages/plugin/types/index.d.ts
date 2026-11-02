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
  /**
   * State of the disposable remote link: "pending" while a minted link waits for a phone,
   * "joined" once a remote page has taken the call (joined wins over pending), else "none".
   */
  remoteLink: "none" | "pending" | "joined";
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
