/**
 * Which commands each surface role may send, and which commands may travel only on a transport
 * that answers on the sender's own connection.
 *
 * The allow list keys on the surface's role, never its host: the role says what a surface is (it
 * holds the mic, it only shows state, it is a one-shot caller), and a new host with a known role
 * needs no change here. A command outside its role's list is rejected `not-allowed` before its
 * arguments are even read.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import type { CommandName, SurfaceRole } from "@agtvox/contracts";

/**
 * The commands each role may send:
 *  - `media` (holds the mic on this machine) may send every command;
 *  - `remote-media` (holds the mic through the mailbox) may mute, hang up and end the
 *    conversation, but not mint links or focus the laptop's page;
 *  - `control` (shows state, no mic) may mute, hang up and bring the page forward;
 *  - `launcher` (a one-shot command-line caller) may hang up, bring the page forward and mint a
 *    remote link: `vox link` is the person at the terminal asking for one, and its answer comes
 *    back on the same request, so the link reaches only that caller.
 *
 * The band (`control`) and the phone (`remote-media`) may not mint: a link's fragment is its key,
 * and neither is where a person asks for a new link.
 */
export const SURFACE_ALLOW_LIST: Readonly<Record<SurfaceRole, readonly CommandName[]>> = {
  media: ["call.start", "call.setMuted", "call.hangUp", "conversation.end", "remoteLink.mint", "page.focus"],
  "remote-media": ["call.setMuted", "call.hangUp", "conversation.end"],
  control: ["call.setMuted", "call.hangUp", "page.focus"],
  launcher: ["call.hangUp", "page.focus", "remoteLink.mint"],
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

