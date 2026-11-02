/**
 * The address of the companion page that `vox start` opens and prints.
 *
 * The bridge itself holds no user name: a call's user is named by the page's URL (`?user=`, see
 * `core/user-name.ts`). `vox start --user <name>` (or `VOX_USER_NAME`) is only a convenience that
 * writes that parameter into the page address it opens, so the page it opens addresses that
 * person.
 */
import { USER_NAME_PARAM } from "./core/user-name.js";

/** The page served by a bridge on loopback `port`, naming `userName` when one is given. */
export function companionPageUrl(port: number, userName: string | null): string {
  const url = new URL(`http://127.0.0.1:${String(port)}/`);
  if (userName !== null) url.searchParams.set(USER_NAME_PARAM, userName);
  return url.href;
}
