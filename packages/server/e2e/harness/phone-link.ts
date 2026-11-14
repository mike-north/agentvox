/** Mints a phone link for the call loop using the bridge selected for that run. */
import { socketFetch } from "../../src/socket-http.js";

/** The checkout's link command, which returns its result without printing the link. */
type MintLink = (port: number, user: string | null, fetchImpl?: typeof fetch) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Uses the checkout's link command through the run's private listener. */
export function mintPhoneLink(mintLink: MintLink, port: number, home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return mintLink(port, null, socketFetch(port, home));
}
