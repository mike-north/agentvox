/**
 * A reload recovers only this page's unexpired tab credential.
 * @see ../../../../docs/superpowers/specs/2026-12-09-phone-rejoin-design.md
 */
import { expect, it } from "vitest";
import { RejoinStore } from "../../src/web/rejoin-store.js";
import { newKey, toBase64Url } from "../../src/mailbox/crypto.js";

it("recovers by mailbox id, expires without renewal, and removes the mirror on end", () => {
  const memory = new Map<string, string>();
  const storage = {
    get length() { return memory.size; },
    key: (index: number) => [...memory.keys()][index] ?? null,
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
    removeItem: (key: string) => { memory.delete(key); },
  };
  const origin = "https://bucket.example";
  const page = `${origin}/calls/test-call/index.html`;
  const routes = { status: page, control: page, media: page, rejoin: page, rejoinAnswer: page, page, expiresAt: 500, revision: 1 };
  const entry = { id: "test-call", key: toBase64Url(newKey()), claim: toBase64Url(newKey()), routes,
    rejoinUntil: 300, windowMs: 200, attempt: 0, seq: 0 };
  const original = new RejoinStore(storage, new URL(page), () => 100);
  original.save(entry);
  expect(new RejoinStore(storage, new URL(page), () => 200).entry).toEqual(entry);
  expect(new RejoinStore(storage, new URL(page), () => 300).entry).toBeNull();
  original.save(entry);
  memory.set("unrelated", "keep");
  expect(new RejoinStore(storage, new URL(`${origin}/calls/other/index.html#m=invitation`), () => 200).entry).toBeNull();
  expect([...memory.keys()]).toEqual(["unrelated"]);
  memory.delete("unrelated");
  original.save(entry);
  original.clear();
  expect(memory.size).toBe(0);
});
