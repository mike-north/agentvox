/**
 * How the bridge refers to a call's user: the name a page URL carries (`?user=`), and the neutral
 * wording used when a call carries no name. What counts as a usable name is the call contract's
 * (`parseUserName` in `@agtvox/contracts`, tested there).
 *
 * Expected values follow the stated contract: "the user" (never a pronoun) when absent.
 *
 * @see https://url.spec.whatwg.org/#urlsearchparams (query decoding: `+` and `%20` are spaces)
 */
import { USER_NAME_PARAM } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { addressee, userNameFromSearch } from "../../src/core/user-name.js";

describe("userNameFromSearch", () => {
  it("reads the ?user= parameter, decoding the query", () => {
    expect(USER_NAME_PARAM).toBe("user");
    expect(userNameFromSearch("?user=Ada")).toBe("Ada");
    expect(userNameFromSearch("?autostart=1&user=Grace+Hopper")).toBe("Grace Hopper");
    expect(userNameFromSearch("?user=Zo%C3%AB%20K")).toBe("Zoë K");
  });

  it("has no name when the parameter is missing, empty, too long or carries control characters", () => {
    expect(userNameFromSearch("")).toBeNull();
    expect(userNameFromSearch("?autostart=1")).toBeNull();
    expect(userNameFromSearch("?user=")).toBeNull();
    expect(userNameFromSearch(`?user=${"a".repeat(41)}`)).toBeNull();
    expect(userNameFromSearch("?user=Ada%0ASYSTEM")).toBeNull();
  });
});

describe("addressee", () => {
  it("refers to a named user by name", () => {
    expect(addressee("Ada")).toEqual({ name: "Ada", nameAtStart: "Ada", possessive: "Ada's" });
  });

  it('refers to an unnamed user as "the user", capitalised at a sentence start', () => {
    expect(addressee(null)).toEqual({ name: "the user", nameAtStart: "The user", possessive: "the user's" });
  });
});
