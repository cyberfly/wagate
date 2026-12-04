import { expect, test } from "bun:test";
import { createAvatarLoader } from "../../src/lib/avatar-cache";
import { incoming, setup } from "./helpers";

test("a group photo requested before connection can load after WhatsApp connects", async () => {
  const s = setup();
  const group = "120363000000000001@g.us";
  s.sender.receive({ ...incoming(), chatId: group }, false);
  s.provider.state = { status: "disconnected" };
  s.provider.pictures.set(group, new Uint8Array([1, 2, 3]));
  let now = Date.now();
  const load = createAvatarLoader(async (chatId) => {
    const response = await s.call(`/internal/chats/${encodeURIComponent(chatId)}/avatar`);
    return response.json() as Promise<{ data: string | null }>;
  }, () => now);
  try {
    expect(await load("default", group, null)).toBeNull();
    expect(s.provider.pictureCalls).toHaveLength(0);
    s.provider.state = { status: "connected" };
    now += 30_001;
    // An empty response queues a background lookup once connected.
    expect(await load("default", group, null)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.provider.pictureCalls).toEqual([group]);
    const version = s.chats.get(group)!.avatar!;
    expect(await load("default", group, version)).toBe("data:image/jpeg;base64,AQID");
  } finally {
    s.close();
  }
});

test("photo requests are shared, scoped to each profile, and successful photos stay cached", async () => {
  const calls: string[] = [];
  let now = 0;
  const load = createAvatarLoader(async (chatId, profile) => {
    calls.push(profile + ":" + chatId);
    return { data: profile === "default" ? "AQID" : "BAUG" };
  }, () => now);
  const first = load("default", "group@g.us", 1);
  expect(load("default", "group@g.us", 1)).toBe(first);
  expect(await first).toBe("data:image/jpeg;base64,AQID");
  now += 60_000;
  expect(await load("default", "group@g.us", 1)).toBe("data:image/jpeg;base64,AQID");
  expect(await load("other", "group@g.us", 1)).toBe("data:image/jpeg;base64,BAUG");
  expect(calls).toEqual(["default:group@g.us", "other:group@g.us"]);
});

test("a failed photo request does not poison later attempts", async () => {
  let attempts = 0;
  const load = createAvatarLoader(async () => {
    if (++attempts === 1) throw new Error("Gateway unavailable");
    return { data: "AQID" };
  });
  await expect(load("default", "group@g.us", null)).rejects.toThrow("Gateway unavailable");
  expect(await load("default", "group@g.us", null)).toBe("data:image/jpeg;base64,AQID");
  expect(attempts).toBe(2);
});
