/**
 * The phone's controls during a remote call, written to the mailbox for the laptop bridge to read
 * (see `MailboxService` in `mailbox/mailbox.ts`). Today the only control is the microphone's mute
 * state, so that a mute pressed on the phone shows in the laptop's terminal band.
 *
 * Each write seals `{ seq, muted }` under the link's key (AAD bound to the control role) and PUTs
 * it to the presigned control URL. Writes go out one at a time in the order they were asked for,
 * with `seq` rising, so the object ends up holding the newest state and the laptop never acts on
 * an older one read late.
 */
import { seal } from "../mailbox/crypto.js";
import { controlAad, type MailboxLink } from "../mailbox/link.js";

/** Writes the phone's mute state for the laptop. */
export type MuteReporter = (muted: boolean) => Promise<void>;

/**
 * Builds the reporter for `link`. A failed PUT is dropped (the mute itself already applies on the
 * phone, and the next change writes the whole state again); the returned promise never rejects.
 */
export function controlReporter(
  link: MailboxLink,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): MuteReporter | null {
  const url = link.controlPutUrl;
  if (url === null) return null;
  let seq = 0;
  let queue: Promise<void> = Promise.resolve();
  return (muted) => {
    seq += 1;
    const body = { seq, muted };
    queue = queue.then(async () => {
      try {
        const sealed = await seal(link.key, controlAad(link.id), JSON.stringify(body));
        await fetchFn(url, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: sealed.slice(),
        });
      } catch {
        // Best effort; see above.
      }
    });
    return queue;
  };
}
