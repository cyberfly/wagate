import { test, expect } from "bun:test";
import { setup } from "./helpers";
import { normalizeChat } from "../src/messaging/baileys/normalizer";
import { ChatRepository } from "../src/chats/chat-repository";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrations } from "../src/db/schema";
import { openDatabase } from "../src/db/database";
const id = (n: number) => `6012000000${n}@s.whatsapp.net`;
const seen = (s: ReturnType<typeof setup>, n: number, at: number) =>
  s.chats.apply({ id: id(n), type: "direct", lastMessageAt: at });
test("account sync never adds chats it cannot place; it only updates known ones", () => {
  const s = setup();
  // An archive, mute, pin or read marker for a chat with no known activity.
  expect(s.chats.apply({ id: id(1), type: "direct", archived: true })).toBe(false);
  expect(s.chats.apply({ id: id(1), type: "direct", pinnedAt: 5 })).toBe(false);
  expect(s.chats.get(id(1))).toBeNull();
  expect(seen(s, 1, 1000)).toBe(true);
  expect(s.chats.apply({ id: id(1), type: "direct", archived: true })).toBe(true);
  expect(s.chats.get(id(1))).toMatchObject({
    lastMessageAt: 1000,
    archived: true,
    pinned: false,
  });
  // Older activity never moves a chat back in time.
  seen(s, 1, 10);
  expect(s.chats.get(id(1))!.lastMessageAt).toBe(1000);
  s.close();
});
test("the inbox follows WhatsApp: pinned first, then by activity, archived last", () => {
  const s = setup();
  seen(s, 1, 1000);
  seen(s, 2, 5000);
  seen(s, 3, 3000);
  seen(s, 4, 9000);
  seen(s, 5, 2000);
  s.chats.apply({ id: id(3), type: "direct", pinnedAt: 100 });
  s.chats.apply({ id: id(1), type: "direct", pinnedAt: 200 });
  s.chats.apply({ id: id(4), type: "direct", archived: true });
  // Chats known only by id, with no activity, stay out of the list.
  s.chats.upsert({
    id: id(6),
    provider: "whatsapp",
    name: id(6),
    type: "direct",
    lastMessageAt: null,
  });
  const order = () => s.chats.list().map((c) => c.id);
  expect(order()).toEqual([id(1), id(3), id(2), id(5), id(4)]);
  // Unpinning and unarchiving put chats back in activity order.
  s.chats.apply({ id: id(1), type: "direct", pinnedAt: null });
  s.chats.apply({ id: id(4), type: "direct", archived: false });
  expect(order()).toEqual([id(3), id(4), id(2), id(5), id(1)]);
  // A new message moves a chat to the top of the unpinned chats.
  s.sender.receive(
    {
      id: "m",
      provider: "whatsapp",
      providerMessageId: "m",
      chatId: id(5),
      senderId: id(5),
      direction: "incoming",
      type: "text",
      text: "hi",
      timestamp: 20000,
    },
    true,
  );
  expect(order()).toEqual([id(3), id(5), id(4), id(2), id(1)]);
  s.close();
});
test("chat events take the latest of WhatsApp's timestamps and normalise pins", () => {
  // History entries may have only lastMsgTimestamp, sometimes as a Long.
  expect(
    normalizeChat({
      id: "111222333@lid",
      conversationTimestamp: null,
      // A protobuf Long, as history sync delivers it.
      lastMsgTimestamp: { toNumber: () => 1_757_000_000 },
    }),
  ).toEqual({
    id: "111222333@lid",
    type: "direct",
    lastMessageAt: 1_757_000_000_000,
  });
  expect(
    normalizeChat({
      id: "120363000000000000@g.us",
      name: "Launch crew",
      conversationTimestamp: 1_757_000_100,
      lastMessageRecvTimestamp: 1_757_000_050,
      pinned: 1_757_000_000,
      archived: false,
    }),
  ).toEqual({
    id: "120363000000000000@g.us",
    type: "group",
    name: "Launch crew",
    lastMessageAt: 1_757_000_100_000,
    pinnedAt: 1_757_000_000_000,
    archived: false,
  });
  // Account-sync pins are already in milliseconds; an unpin is null.
  expect(normalizeChat({ id: id(1), pinned: 1_757_000_000_123 })).toMatchObject({
    pinnedAt: 1_757_000_000_123,
  });
  expect(normalizeChat({ id: id(1), pinned: null })).toMatchObject({
    pinnedAt: null,
  });
  expect(normalizeChat({ id: id(1), archived: null })).toEqual({
    id: id(1),
    type: "direct",
  });
  expect(normalizeChat({ id: "status@broadcast" })).toBeNull();
});
test("unlimited inbox pins are stored and survive WhatsApp pin updates", () => {
  const s = setup();
  s.db.transaction(() => {
    for (let n = 1; n <= 1005; n++) {
      seen(s, n, n * 1000);
      s.chats.setPinned(id(n), true);
    }
  })();
  expect(s.chats.list()).toHaveLength(1005);
  expect(s.chats.list().every((c) => c.pinned)).toBe(true);
  s.chats.apply({ id: id(1), type: "direct", pinnedAt: null });
  expect(new ChatRepository(s.db).get(id(1))!.pinned).toBe(true);
  s.chats.setPinned(id(1), false);
  s.chats.apply({ id: id(1), type: "direct", pinnedAt: Date.now() });
  expect(new ChatRepository(s.db).get(id(1))!.pinned).toBe(false);
  expect(s.chats.list().at(-1)!.id).toBe(id(1));
  s.close();
});
test("chat previews use the latest stored message", () => {
  const s = setup();
  const message = { id: "latest", provider: "whatsapp" as const, providerMessageId: "latest",
    chatId: id(1), senderId: id(1), direction: "incoming" as const, type: "text" as const,
    text: "Latest preview", timestamp: 2000 };
  s.sender.receive(message, true);
  s.sender.receive({ ...message, id: "old", providerMessageId: "old", text: "Older preview", timestamp: 1000 }, true);
  expect(s.chats.list()[0].lastMessage).toBe("Latest preview");
  s.close();
});

test("pinned chats and groups can move in either direction and keep their order", () => {
  const s = setup();
  const group = "120363000000000001@g.us";
  seen(s, 1, 1000);
  seen(s, 2, 2000);
  seen(s, 3, 3000);
  s.chats.apply({ id: group, type: "group", lastMessageAt: 4000, pinnedAt: 100 });
  s.chats.setPinned(id(1), true);
  s.chats.setPinned(id(2), true);
  const pins = () => new ChatRepository(s.db).list().filter((c) => c.pinned).map((c) => c.id);
  expect(pins()).toEqual([id(2), id(1), group]);
  s.chats.movePinned(group, id(2), "before");
  expect(pins()).toEqual([group, id(2), id(1)]);
  s.chats.movePinned(group, id(2), "after");
  expect(pins()).toEqual([id(2), group, id(1)]);
  // Activity and pin timestamps arriving later cannot undo manual order.
  s.chats.apply({ id: id(1), type: "direct", lastMessageAt: 99999, pinnedAt: 999999 });
  s.chats.apply({ id: group, type: "group", pinnedAt: 999999 });
  s.chats.setPinned(id(2), true);
  expect(pins()).toEqual([id(2), group, id(1)]);
  // A newly pinned chat goes to the top, while unpinned chats follow activity.
  s.chats.setPinned(id(3), true);
  expect(pins()).toEqual([id(3), id(2), group, id(1)]);
  s.chats.setPinned(group, false);
  expect(pins()).toEqual([id(3), id(2), id(1)]);
  expect(s.chats.list().at(-1)!.id).toBe(group);
  s.close();
});

test("pin moves reject unpinned chats and keep archived pins separate", () => {
  const s = setup();
  for (let n = 1; n <= 4; n++) seen(s, n, n * 1000);
  for (let n = 1; n <= 3; n++) s.chats.setPinned(id(n), true);
  s.chats.apply({ id: id(3), type: "direct", archived: true });
  const order = () => s.chats.list().map((c) => c.id);
  const before = order();
  expect(() => s.chats.movePinned(id(1), id(4), "before")).toThrow("Both chats must be pinned");
  expect(() => s.chats.movePinned(id(1), id(3), "after")).toThrow("same archive section");
  expect(() => s.chats.movePinned(id(1), id(1), "after")).toThrow("another pinned chat");
  expect(order()).toEqual(before);
  s.chats.movePinned(id(1), id(2), "before");
  expect(order()).toEqual([id(1), id(2), id(4), id(3)]);
  s.chats.forget(id(1));
  seen(s, 1, 9999);
  expect(s.chats.get(id(1))!.pinned).toBe(false);
  expect(order()).toEqual([id(2), id(1), id(4), id(3)]);
  s.close();
});

test("upgrading preserves existing pins and manual order survives closing the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "wagate-pin-order-"));
  const path = join(dir, "wagate.sqlite");
  let db = new Database(path, { create: true });
  try {
    for (const migration of migrations.slice(0, 15)) db.exec(migration);
    const insert = db.query(`INSERT INTO chats(id,provider_chat_id,name,type,last_message_at,created_at,updated_at,pinned_at)
      VALUES(?1,?1,?1,'direct',1000,1000,1000,?2)`);
    insert.run(id(1), 3000);
    insert.run(id(2), 2000);
    insert.run(id(3), 1000);
    db.close();
    db = openDatabase(path);
    let chats = new ChatRepository(db);
    expect(chats.list().map((c) => c.id)).toEqual([id(1), id(2), id(3)]);
    expect(chats.list().every((c) => c.pinned)).toBe(true);
    chats.movePinned(id(3), id(1), "before");
    db.close();
    db = openDatabase(path);
    chats = new ChatRepository(db);
    expect(chats.list().map((c) => c.id)).toEqual([id(3), id(1), id(2)]);
    // Unpinning a synced pin does not let its former rank affect unpinned order.
    chats.apply({ id: id(3), type: "direct", pinnedAt: null });
    chats.apply({ id: id(3), type: "direct", lastMessageAt: 9999 });
    expect(chats.list().map((c) => c.id)).toEqual([id(1), id(2), id(3)]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
