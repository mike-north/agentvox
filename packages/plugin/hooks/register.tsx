/**
 * voice-claude status band: a one-line bar above the prompt, shown only while a voice call is
 * live on this session, that links to the companion page and says what the call is doing
 * (listening, working on a request, waiting for a permission answer). The bridge is polled over
 * HTTP every few seconds; when it is down, unbound, bound elsewhere, or the call is off, the
 * band draws nothing and the prompt looks as it always does.
 */
import { atom, read, update } from "claude-code";
import type { Register } from "claude-code";

import type { VoiceStatus } from "../types";

/** Where the local bridge listens; matches packages/server's default port. */
const PAGE_URL = "http://127.0.0.1:7331";
const STATE_URL = `${PAGE_URL}/api/state`;
/** How often the bridge is asked for its state. */
const POLL_MS = 5000;

const status = atom({ plugin: "voice-claude", key: "status" } as const, null);

/** Shape of the bridge's `/api/state` answer (only the fields the band reads). */
type BridgeState = {
  boundSession: { label: string; sessionId: string | null } | null;
  voiceConnected: boolean;
  activeDelegationId: string | null;
  pendingPermission: { toolName: string } | null;
  relay: { code: string } | null;
};

function parseState(text: string): BridgeState | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    return value as BridgeState;
  } catch {
    return null;
  }
}

function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** Whether a call is live on this very session: the only time the band is drawn. */
function isLiveHere(s: VoiceStatus): boolean {
  return s.reachable && s.boundHere && s.voiceConnected;
}

/** One-line description of the live call, worded for a glance. */
function describe(s: VoiceStatus): { text: string; color: "green" | "yellow" } {
  if (s.pendingTool !== null) return { text: `waiting for permission: ${s.pendingTool}`, color: "yellow" };
  if (s.working) return { text: "listening · working on a request", color: "green" };
  return { text: "listening", color: "green" };
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    const sessionId = await $.session.id();

    const poll = async (): Promise<void> => {
      let fresh: VoiceStatus;
      try {
        const res = await $.http.fetch(STATE_URL);
        const state = res.ok ? parseState(res.text) : null;
        fresh =
          state === null
            ? { reachable: false, boundLabel: null, boundHere: false, voiceConnected: false, working: false, pendingTool: null, relayCode: null }
            : {
                reachable: true,
                boundLabel: state.boundSession?.label ?? null,
                boundHere: state.boundSession?.sessionId === sessionId,
                voiceConnected: state.voiceConnected,
                working: state.activeDelegationId !== null,
                pendingTool: state.pendingPermission?.toolName ?? null,
                relayCode: state.relay === null ? null : formatCode(state.relay.code),
              };
      } catch {
        fresh = { reachable: false, boundLabel: null, boundHere: false, voiceConnected: false, working: false, pendingTool: null, relayCode: null };
      }
      const previous = await read($, status);
      if (JSON.stringify(previous) !== JSON.stringify(fresh)) await update($, status, () => fresh);
    };

    void poll();
    $.clock.every(POLL_MS, () => {
      void poll();
    });
    return next(e);
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const s = await read($, status);
    if (e.props.hasSurvey || s === null || !isLiveHere(s)) return next(e);

    const { Box, Text, Link, Button } = $.ui.resolve(e);
    // The Link is an OSC 8 span or an anchor where the surface honours one; the button opens
    // the page through the host for surfaces that draw a plain http URL as text.
    const openPage = (): void => {
      $.process.run(["open", PAGE_URL]).catch(() => {
        $.ui.toast(`Open ${PAGE_URL} in your browser`);
      });
    };
    const { text, color } = describe(s);
    return (
      <Box>
        <Text dimColor>voice </Text>
        <Link href={PAGE_URL}>{PAGE_URL}</Link>
        <Text dimColor> · </Text>
        <Text color={color}>{text}</Text>
        {s.relayCode !== null ? <Text dimColor> · relay code {s.relayCode}</Text> : null}
        <Text> </Text>
        <Button key="open" label="Open page" onPress={openPage} />
      </Box>
    );
  });
};
