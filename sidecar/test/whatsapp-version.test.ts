import { expect, test } from "bun:test";
import { DEFAULT_CONNECTION_CONFIG, type WAVersion } from "@whiskeysockets/baileys";
import { createVersionResolver } from "../src/messaging/baileys/version";

test("uses the live WhatsApp revision and refreshes it after one hour", async () => {
  let time = 0;
  let calls = 0;
  const resolve = createVersionResolver(async (options) => {
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    return { version: [2, 3000, ++calls] as WAVersion, isLatest: true };
  }, () => time);
  expect(await resolve()).toEqual([2, 3000, 1]);
  expect(await resolve()).toEqual([2, 3000, 1]);
  time = 3_600_000;
  expect(await resolve()).toEqual([2, 3000, 2]);
});

test("does not cache a helper's silent fallback as a successful live lookup", async () => {
  let calls = 0;
  const resolve = createVersionResolver(async () => ({
    version: [2, 3000, ++calls] as WAVersion, isLatest: calls > 1,
  }));
  expect(await resolve()).toEqual(DEFAULT_CONNECTION_CONFIG.version);
  expect(await resolve()).toEqual([2, 3000, 2]);
});

test("keeps the last good version when refresh fails", async () => {
  let time = 0;
  const resolve = createVersionResolver(async () => {
    if (time) throw new Error("offline");
    return { version: [2, 3000, 123] as WAVersion, isLatest: true };
  }, () => time);
  expect(await resolve()).toEqual([2, 3000, 123]);
  time = 3_600_000;
  expect(await resolve()).toEqual([2, 3000, 123]);
});

test("uses the release default when the first lookup throws", async () => {
  const resolve = createVersionResolver(async () => { throw new Error("offline"); });
  expect(await resolve()).toEqual(DEFAULT_CONNECTION_CONFIG.version);
});
