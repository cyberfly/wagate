import { test, expect } from "bun:test";
import { setup, incoming, chatId } from "./helpers";
test("pin positioning is local, validates input, and requires desktop access", async () => {
  const s = setup();
  const group = "120363000000000001@g.us";
  s.sender.receive(incoming(), false);
  s.sender.receive({ ...incoming("group"), chatId: group }, false);
  s.chats.setPinned(chatId, true);
  s.chats.setPinned(group, true);
  const path = "/internal/chats/" + encodeURIComponent(chatId) + "/pin-position";
  const move = { relativeTo: group, position: "before" };
  s.provider.state = { status: "disconnected" };
  expect((await s.call(path, "PUT", move)).status).toBe(200);
  const snapshot = await (await s.call("/internal/snapshot")).json();
  expect(snapshot.chats.map((c: { id: string }) => c.id)).toEqual([chatId, group]);
  expect((await s.call(path, "PUT", { ...move, position: "up" })).status).toBe(400);
  expect((await s.call(path, "PUT", { position: "before" })).status).toBe(400);
  expect((await s.call(path, "PUT", { ...move, relativeTo: "60199999999@s.whatsapp.net" })).status).toBe(404);
  const key = s.keys.create("read", ["chats.read"]);
  expect((await s.call(path, "PUT", move, key.key)).status).toBe(403);
  s.chats.setPinned(group, false);
  expect((await s.call(path, "PUT", move)).status).toBe(400);
  s.close();
});
test("inbox pins require desktop access and validate chat and boolean input", async () => {
  const s = setup();
  s.sender.receive(incoming(), false);
  const path = "/internal/chats/" + encodeURIComponent(chatId) + "/pin";
  expect((await s.call(path, "PUT", { pinned: true })).status).toBe(200);
  expect(s.chats.get(chatId)!.pinned).toBe(true);
  expect((await (await s.call("/internal/snapshot")).json()).chats[0].pinned).toBe(true);
  expect((await s.call(path, "PUT", { pinned: "yes" })).status).toBe(400);
  expect((await s.call("/internal/chats/60199999999%40s.whatsapp.net/pin", "PUT", { pinned: true })).status).toBe(404);
  const key = s.keys.create("read", ["chats.read"]);
  expect((await s.call(path, "PUT", { pinned: false }, key.key)).status).toBe(403);
  expect((await s.call(path, "PUT", { pinned: false })).status).toBe(200);
  expect(s.chats.get(chatId)!.pinned).toBe(false);
  s.close();
});
test("health is minimal; all data routes require authentication and reject browser origins", async () => {
  const s = setup();
  expect((await s.app.request("/health")).status).toBe(200);
  expect((await s.app.request("/v1/chats")).status).toBe(401);
  expect(
    (
      await s.call(
        "/internal/settings",
        "GET",
        undefined,
        "test-desktop-token",
        { Origin: "https://evil.example" },
      )
    ).status,
  ).toBe(403);
  s.close();
});
test("scopes separate reads, sends and desktop secrets; revocation is immediate", async () => {
  const s = setup();
  const key = s.keys.create("read only", ["messages.read"]);
  expect((await s.call("/v1/chats", "GET", undefined, key.key)).status).toBe(
    403,
  );
  expect(
    (
      await s.call(
        "/v1/chats/" + chatId + "/messages",
        "GET",
        undefined,
        key.key,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await s.call(
        "/v1/messages/send",
        "POST",
        { to: "60123456789", text: "Hello" },
        key.key,
      )
    ).status,
  ).toBe(403);
  expect(
    (await s.call("/internal/settings", "GET", undefined, key.key)).status,
  ).toBe(403);
  s.keys.revoke(key.id);
  expect((await s.call("/v1/status", "GET", undefined, key.key)).status).toBe(
    401,
  );
  s.close();
});
test("send via phone convenience persists messages and validates input", async () => {
  const s = setup();
  const key = s.keys.create("sender", ["messages.send"]);
  const response = await s.call(
    "/v1/messages/send",
    "POST",
    { to: "+60123456789", text: " Hello " },
    key.key,
  );
  expect(response.status).toBe(200);
  expect(s.provider.sent[0]).toMatchObject({ chatId, text: "Hello" });
  expect(s.messages.page(chatId).messages).toHaveLength(1);
  expect(
    (
      await s.call(
        "/v1/messages/send",
        "POST",
        { to: "bad", text: "Hello" },
        key.key,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await s.call(
        "/v1/messages/send",
        "POST",
        { to: "60123456789", text: " " },
        key.key,
      )
    ).status,
  ).toBe(400);
  expect(s.provider.sent).toHaveLength(1);
  await s.provider.disconnect();
  expect(
    (
      await s.call(
        "/v1/messages/send",
        "POST",
        { to: "60123456789", text: "Hello" },
        key.key,
      )
    ).status,
  ).toBe(400);
  s.close();
});
test("settings never return credentials; unsupported automation mode rejected", async () => {
  const s = setup();
  s.sender.receive(incoming(), false);
  const response = await s.call("/internal/settings", "PUT", {
    model: "provider/model",
    systemPrompt: "Be helpful",
    contextSize: 20,
    apiKey: "secret-openrouter-test",
  });
  expect(response.status).toBe(200);
  expect(await (await s.call("/internal/settings")).text()).not.toContain(
    "secret-openrouter-test",
  );
  expect(s.vault.get("openrouter")).toBe("secret-openrouter-test");
  expect(
    (
      await s.call("/internal/chats/" + chatId + "/mode", "PUT", {
        mode: "autopilot",
      })
    ).status,
  ).toBe(400);
  expect(
    (await s.call("/v1/chats/" + chatId + "/messages?limit=900")).status,
  ).toBe(400);
  expect(
    (await s.call("/v1/chats/" + chatId + "/messages?cursor=bad")).status,
  ).toBe(400);
  s.close();
});
test("malformed JSON and oversized bodies do not reach services", async () => {
  const s = setup();
  expect(
    (
      await s.app.request("/v1/messages/send", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-desktop-token",
          "Content-Type": "application/json",
        },
        body: "{bad",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await s.call("/v1/messages/send", "POST", {
        to: "60123456789",
        text: "x".repeat(100000),
      })
    ).status,
  ).toBe(413);
  expect(s.provider.sent).toHaveLength(0);
  s.close();
});
