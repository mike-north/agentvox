/**
 * What the band draws: the bridge's state as the band's last poll of the surface snapshot read it,
 * seen from this session, plus what this band's own presses are waiting for. Every value but the
 * press fields (`mutePending`, `hangUpPending`, `calling`, `question`, `callError`, `helpOpen`) comes from observed
 * bridge state. Receipt health conservatively interprets delivery across the band's uninterrupted
 * observation of a live call; it does not infer receipt from session-wide activity. A press never
 * changes confirmed call or request state.
 */
export interface VoiceStatus {
  /** Last unexpected call end, visible in every session until the next call action. */
  readonly dropped?: "connection-lost" | "expired" | "unknown";
  /** Whether the last poll got a well-formed snapshot: false while no bridge answers. */
  reachable: boolean;
  /**
   * The `.env` settings the bridge lacks for a call, by name (never a value); empty when it can
   * call, and empty while no bridge answers, since nothing has been checked then.
   */
  voiceMissing: string[];
  /** Label of the agent session the bridge is bound to, if any. */
  boundLabel: string | null;
  /** Whether the bound session is this one (the bridge's session id equals this session's id now). */
  boundHere: boolean;
  /**
   * Where the bridge's call is: `none`; `placing`, placed from the bound session and waiting for
   * a page to start it; `lapsed`, placed but no page started it in time; `connecting`, being set
   * up; `live`, up (or being hung up); `reconnecting`, retained for the disconnected phone.
   */
  call: "none" | "placing" | "lapsed" | "connecting" | "live" | "reconnecting";
  /** Remaining phone continuity when signing credentials shorten the configured window. */
  readonly rejoinLimitedUntil?: number;
  /** Whether the bridge has the call's microphone muted. */
  muted: boolean;
  /** Whether a mute press of this band waits for its ack and the state that reflects it. */
  mutePending: boolean;
  /** Whether this band's Hang up waits for its own acknowledgement and matching state revision. */
  hangUpPending: boolean;
  /** Tool awaiting a permission answer, if any. */
  pendingTool: string | null;
  /**
   * The disposable remote link, where the bridge has remote links configured: "joined" while a
   * phone holds the call's microphone, "pending" while a minted link waits for a phone (joined wins
   * over pending), else "none".
   */
  remoteLink: "none" | "pending" | "joined";
  /**
   * What is wrong, or not yet known, about the link between the call and Claude, in the user's
   * words, for a call on this session. Unknown receipt requires delivery observed in the current
   * uninterrupted live-call segment without per-id confirmation. Null means no warning can be
   * justified by the available evidence, not proof that Claude received any request.
   */
  health: { text: string; known: boolean } | null;
  /**
   * A note, with nothing wrong, for a call on this session: the call moved here from another
   * session whose last request was already handed over there and waits behind Claude's current
   * work, in the user's words naming that session. Null when there is no such request.
   */
  requestElsewhere: string | null;
  /**
   * A Call press (or `/agentvox:vox`) under way: `starting` Agent Vox because none answered, or
   * `asking` the bridge to place the call; null when none.
   */
  calling: "starting" | "asking" | null;
  /**
   * The question a press put to the person: a call is up (or `starting`) in session `label`, on the
   * phone when `phone`, and Call here would hang it up. `call` is the bridge's id for that call,
   * sent back with a yes.
   */
  question: { label: string; call: string; starting: boolean; phone: boolean } | null;
  /** Why the last Call press could not call, in words the person can act on; null when none. */
  callError: string | null;
  /** Whether the person opened the band's help, which says in words what everything on it means. */
  helpOpen: boolean;
}

declare module "claude-code" {
  interface PluginState {
    agentvox: {
      status: VoiceStatus | null;
      /** How many frames the band's spinner has advanced; it moves only while something is under way. */
      spinnerStep: number;
    };
  }
}
