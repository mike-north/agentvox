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
 * is therefore only as trustworthy as the surface that sends it, and so is `call.place`. A band
 * (`control`) sends `call.place` solely from its Call control and the `/agentvox:vox` command, and a
 * launcher's `session.bind` comes from the person at the terminal running a command; the allow
 * list does not enforce either. Whatever sends them, the bridge never lets a bind move a call
 * that is up on another session. A bridge-side check of
 * who may bind belongs in one place, the `session.bind` handler's `authorizeSessionBind`
 * step in `server.ts`, so it can be tightened without touching this table.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import type { CommandName, SurfaceRole } from "@agtvox/contracts";

/**
 * The commands each role may send:
 *  - `media` (holds the mic on this machine) may send every command but `call.place`, `remoteLink.cancel` and `remoteLink.mintForSession`: a page
 *    starts the call a session placed, it does not place one;
 *  - `remote-media` (holds the mic through the mailbox) may mute, report its microphone lost,
 *    hang up and end the conversation, but not mint links, focus the laptop's page or choose the
 *    session;
 *  - `control` (shows state, no mic) may mute, hang up, bring the page forward, cancel an unconsumed link by ID, and place a call
 *    from its session (`call.place`, the band's Call), and bind an idle bridge and mint for its session
 *    (`remoteLink.mintForSession`, the user command); it keeps `session.bind` only for bands
 *    older than `call.place`;
 *  - `launcher` (a one-shot command-line caller) may hang up, bring the page forward, bind the
 *    bridge to a session and mint a remote link: `vox link` is the person at the terminal asking for one, and its answer comes
 *    back on the same request, so the link reaches only that caller.
 *
 * The band cannot use the launcher's unscoped mint. Its session-scoped capability is sent only
 * for an engine-attested direct user command; automatic band activity never sends it. The phone
 * (`remote-media`) may not mint. Only the two roles that hold a microphone
 * (`media`, `remote-media`) may report it lost; the bridge further takes the report only from the
 * one holding the call.
 */
export const SURFACE_ALLOW_LIST: Readonly<Record<SurfaceRole, readonly CommandName[]>> = {
  media: [
    "call.start",
    "call.setMuted",
    "call.reportMicrophone",
    "call.hangUp",
    "conversation.end",
    "remoteLink.mint",
    "page.focus",
    "call.reportPeer",
    "session.bind",
  ],
  "remote-media": ["call.setMuted", "call.reportMicrophone", "call.hangUp", "conversation.end"],
  control: ["remoteLink.mintForSession", "remoteLink.cancel", "call.setMuted", "call.hangUp", "page.focus", "session.bind", "call.place"],
  launcher: ["call.hangUp", "page.focus", "remoteLink.mint", "session.bind"],
};

/**
 * Commands whose result carries a secret: `call.start`'s SDP answer and both invitation mints' link,
 * whose fragment is the key. Their ack may only go back on the connection the command came in
 * on, never into a store that keeps acks for a later pickup.
 */
export const SECRET_RESULT_COMMANDS: readonly CommandName[] = ["call.start", "remoteLink.mint", "remoteLink.mintForSession"];

/**
 * Commands whose accepted runs the dispatcher leaves out of the event log (no `surface.command`
 * or `surface.ack` line), because their handler writes its own, bounded record. A page can send
 * them as fast as it likes; logging every run would make the log's size the page's choice.
 * Rejections are logged like any command's.
 */
export const SELF_RECORDING_COMMANDS: readonly CommandName[] = ["call.reportPeer"];

/**
 * How a transport answers a command: `connection` answers on the connection the command came in
 * on (the WebSocket, `POST /api/surface/commands`); `stored` keeps the ack for the sender to pick
 * up later (polling, the mailbox), so anything in it could be read by whoever reads the store.
 */
export type CommandTransport = "connection" | "stored";

