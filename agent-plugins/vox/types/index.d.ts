/**
 * What the band draws: the bridge's state as the band's last poll of the surface snapshot read it,
 * seen from this session, plus which of the band's own commands still wait for the bridge. Every
 * value but the two pending cues is the bridge's confirmed state; a press never changes one.
 */
export interface VoiceStatus {
  /** Whether the last poll got a well-formed snapshot; false draws no band. */
  reachable: boolean;
  /** Label of the agent session the bridge is bound to, if any. */
  boundLabel: string | null;
  /** Whether the bound session is this one (the bridge's session id equals this session's id now). */
  boundHere: boolean;
  /** Whether a voice call is up: the bridge's call phase is `live` or `ending`. */
  voiceConnected: boolean;
  /** Whether the bridge has the call's microphone muted. */
  muted: boolean;
  /** Whether a mute press of this band waits for its ack and the state that reflects it. */
  mutePending: boolean;
  /** Whether a spoken request is in flight (the bridge's `agent.requests` is not empty). */
  working: boolean;
  /** Tool awaiting a permission answer, if any. */
  pendingTool: string | null;
  /**
   * The disposable remote link, where the bridge has remote links configured: "joined" while a
   * phone holds the call's microphone, "pending" while a minted link waits for a phone (joined wins
   * over pending), else "none".
   */
  remoteLink: "none" | "pending" | "joined";
  /** Whether this band's Bind here press waits for the bridge's answer. */
  bindPending: boolean;
}

declare module "claude-code" {
  interface PluginState {
    vox: {
      status: VoiceStatus | null;
      /**
       * Wall-clock ms until which the band shows even before a call is up: set when the voice
       * command runs so the bar appears while the page opens and connects; cleared once the
       * call is live, on Disconnect, or when it expires.
       */
      armedUntil: number | null;
      /**
       * Which frame of the band's thinking wheel to draw (an index into its glyphs). It advances
       * on a timer only while a spoken request is being worked on, so the band redraws to turn it.
       */
      wheelFrame: number;
    };
  }
}
