/**
 * Which commands each surface role may send, and which commands may travel only on a transport
 * that answers on the sender's own connection.
 *
 * The allow list keys on the surface's role, never its host: the role says what a surface is (it
 * holds the mic, it only shows state, it is a one-shot caller), and a new host with a known role
 * needs no change here. A command outside its role's list is rejected `not-allowed` before its
 * arguments are even read.
 *
 * What the allow list can and cannot guarantee: it keys on the role a surface declares, and the
 * bridge cannot tell a human's press from any local process that claims the role. `session.bind`
 * is therefore only as trustworthy as the surface that sends it. A band (`control`) sends it
 * solely from its explicit "bind here" control, and a launcher sends it because the person at
 * the terminal ran the command; the allow list does not enforce either. A bridge-side check of
 * who may bind belongs in one place, the `session.bind` handler's `authorizeSessionBind`
 * step in `server.ts`, so it can be tightened without touching this table.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import type { CommandName, SurfaceRole } from "@agtvox/contracts";

/**
 * The commands each role may send:
 *  - `media` (holds the mic on this machine) may send every command;
 *  - `remote-media` (holds the mic through the mailbox) may mute, hang up and end the
 *    conversation, but not mint links, focus the laptop's page or choose the session;
 *  - `control` (shows state, no mic) may mute, hang up, bring the page forward and bind the
 *    bridge to a session;
 *  - `launcher` (a one-shot command-line caller) may hang up, bring the page forward, bind the
 *    bridge to a session and mint a remote link: `vox link` is the person at the terminal asking for one, and its answer comes
 *    back on the same request, so the link reaches only that caller.
 *
 * The band (`control`) and the phone (`remote-media`) may not mint: a link's fragment is its key,
 * and neither is where a person asks for a new link.
 */
export const SURFACE_ALLOW_LIST: Readonly<Record<SurfaceRole, readonly CommandName[]>> = {
  media: [
    "call.start",
    "call.setMuted",
    "call.hangUp",
    "conversation.end",
    "remoteLink.mint",
    "page.focus",
    "session.bind",
  ],
  "remote-media": ["call.setMuted", "call.hangUp", "conversation.end"],
  control: ["call.setMuted", "call.hangUp", "page.focus", "session.bind"],
  launcher: ["call.hangUp", "page.focus", "remoteLink.mint", "session.bind"],
};

/**
 * Commands whose result carries a secret: `call.start`'s SDP answer and `remoteLink.mint`'s link,
 * whose fragment is the key. Their ack may only go back on the connection the command came in
 * on, never into a store that keeps acks for a later pickup.
 */
export const SECRET_RESULT_COMMANDS: readonly CommandName[] = ["call.start", "remoteLink.mint"];

/**
 * How a transport answers a command: `connection` answers on the connection the command came in
 * on (the WebSocket, `POST /api/surface/commands`); `stored` keeps the ack for the sender to pick
 * up later (polling, the mailbox), so anything in it could be read by whoever reads the store.
 */
export type CommandTransport = "connection" | "stored";

