/**
 * The slice of werift (a WebRTC stack in TypeScript) the voice stand-in answers the page with.
 *
 * werift's published declarations do not compile under this workspace's strict flags
 * (`exactOptionalPropertyTypes`, and lib checks are not skipped), so they are kept out of the
 * program: the module is loaded by a specifier the compiler does not resolve, and typed here by
 * the few members the stand-in uses. Each member below matches werift 0.25's runtime API.
 *
 * @see https://github.com/shinyoshiaki/werift-webrtc
 */

/** werift's subscribable event. */
export interface WeriftEvent<Args extends readonly unknown[]> {
  subscribe(listener: (...args: Args) => void): unknown;
}

/** One RTP packet as received. */
export interface WeriftRtpPacket {
  readonly payload: Uint8Array;
}

/** A remote media track. */
export interface WeriftTrack {
  readonly onReceiveRtp: WeriftEvent<[WeriftRtpPacket]>;
}

/** A data channel the remote peer opened. */
export interface WeriftDataChannel {
  readonly readyState: string;
  readonly stateChanged: WeriftEvent<[string]>;
  readonly onMessage: WeriftEvent<[string | Uint8Array]>;
  send(data: string): void;
}

/** The answering peer connection. */
export interface WeriftPeerConnection {
  readonly onTrack: WeriftEvent<[WeriftTrack]>;
  readonly onDataChannel: WeriftEvent<[WeriftDataChannel]>;
  readonly localDescription: { readonly sdp: string } | null;
  setRemoteDescription(description: { type: "offer"; sdp: string }): Promise<unknown>;
  createAnswer(): Promise<unknown>;
  setLocalDescription(description: unknown): Promise<unknown>;
  close(): Promise<void>;
}

interface WeriftModule {
  readonly RTCPeerConnection: new (config: Record<string, never>) => WeriftPeerConnection;
}

/** The package name, held in a variable so the compiler does not load its declarations. */
const WERIFT = "werift";

/** Creates an answering peer connection with werift's defaults (host candidates only). */
export async function createPeer(): Promise<WeriftPeerConnection> {
  const werift = (await import(WERIFT)) as WeriftModule;
  return new werift.RTCPeerConnection({});
}
