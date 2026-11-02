/**
 * The companion page address `vox start` opens and prints: the loopback page, naming the user in
 * `?user=` only when `--user` / `VOX_USER_NAME` gave one.
 *
 * @see https://url.spec.whatwg.org/#urlencoded-serializing (spaces serialise as `+`)
 */
import { describe, expect, it } from "vitest";
import { userNameFromSearch } from "../src/core/user-name.js";
import { companionPageUrl } from "../src/page-url.js";

describe("companionPageUrl", () => {
  it("is the bare loopback page when no user is named", () => {
    expect(companionPageUrl(7331, null)).toBe("http://127.0.0.1:7331/");
  });

  it("names the user in ?user=, encoded", () => {
    expect(companionPageUrl(7331, "Ada")).toBe("http://127.0.0.1:7331/?user=Ada");
    expect(companionPageUrl(8000, "Grace Hopper & co")).toBe("http://127.0.0.1:8000/?user=Grace+Hopper+%26+co");
  });

  it("round-trips through the page's own reading of its URL", () => {
    const url = new URL(companionPageUrl(7331, "Zoë K"));
    expect(userNameFromSearch(url.search)).toBe("Zoë K");
  });
});
