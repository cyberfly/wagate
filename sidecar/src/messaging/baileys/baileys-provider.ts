import { CredentialStoreError } from "../../security/vault-loader";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  jidNormalizedUser,
  proto,
  type AnyMessageContent,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import type {
  LastMessage,
  MessagingProvider,
  ProviderEvents,
  SendOptions,
  StoredMessage,
} from "../messaging-provider";
import type { ChatChange, ConnectionState, OutgoingMedia } from "../types";
import { Vault } from "../../security/vault";
import { createAuth } from "./auth";
import { createVersionResolver } from "./version";
import { addResults, groupInfo, groupMembers } from "./groups";
import {
  embeddedThumbnail,
  historyReactions,
  normalizeChange,
  normalizeChat,
  normalizeContacts,
  normalizeMessage,
  normalizeReaction,
  normalizeReceipt,
  senderNames,
  keyLinks,
  phoneLinks,
} from "./normalizer";
export class BaileysProvider implements MessagingProvider {
  private socket?: WASocket;
  private state: ConnectionState = { status: "disconnected" };
  private generation = 0;
  private retries = 0;
  private reconnect?: ReturnType<typeof setTimeout>;
  private qrExpiry?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private logger = pino({ level: "silent" });
  private resolveVersion = createVersionResolver();
  constructor(
    private getVault: () => Promise<Vault>,
    private events: ProviderEvents,
  ) {}
  getConnectionState() {
    return { ...this.state };
  }
  async listGroups() {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    const groups = await socket.groupFetchAllParticipating();
    this.receiveLinks(Object.values(groups).flatMap((g) => g.participants));
    return Object.values(groups)
      .map((g) => groupInfo(g, socket.user))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  async getGroup(id: string) {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    const group = await socket.groupMetadata(id);
    this.receiveLinks(group.participants);
    return groupInfo(group, socket.user);
  }
  async requestHistory(
    before: Parameters<MessagingProvider["requestHistory"]>[0],
    count: number,
  ) {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    const group = before.chatId.endsWith("@g.us");
    await socket.fetchMessageHistory(
      count,
      {
        remoteJid: before.chatId,
        id: before.providerMessageId,
        fromMe: before.direction === "outgoing",
        ...(group && before.senderId !== before.chatId
          ? { participant: before.senderId }
          : {}),
      },
      before.timestamp,
    );
  }
  async addGroupParticipants(groupId: string, phones: string[]) {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    const replies = await socket.groupParticipantsUpdate(
      groupId,
      phones.map((p) => p + "@s.whatsapp.net"),
      "add",
    );
    return addResults(phones, replies);
  }
  async leaveGroup(groupId: string) {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    await socket.groupLeave(groupId);
  }
  async groupMembers(groupId: string) {
    const socket = this.connected();
    const group = await socket.groupMetadata(groupId);
    this.receiveLinks(group.participants);
    return groupMembers(group, socket.user);
  }
  async modifyChat(chatId: string, change: ChatChange, last?: LastMessage | null) {
    const socket = this.connected();
    if ("mute" in change) return socket.chatModify({ mute: change.mute }, chatId);
    if (!last) throw new Error("This chat has no messages on this device yet");
    const lastMessages = [
      { key: this.key(last), messageTimestamp: Math.floor(last.timestamp / 1000) },
    ];
    if ("archive" in change)
      await socket.chatModify({ archive: change.archive, lastMessages }, chatId);
    else if ("read" in change)
      await socket.chatModify({ markRead: change.read, lastMessages }, chatId);
    else await socket.chatModify({ delete: true, lastMessages }, chatId);
  }
  async setBlocked(chatId: string, blocked: boolean) {
    try {
      await this.connected().updateBlockStatus(chatId, blocked ? "block" : "unblock");
    } catch (error) {
      // Baileys needs both of the person's ids, which arrive with their messages.
      if (/Unable to resolve/.test(error instanceof Error ? error.message : ""))
        throw new Error(
          "WhatsApp has not shared this person’s details with this device yet. " +
            (blocked ? "Block" : "Unblock") + " them on your phone.",
        );
      throw error;
    }
  }
  /** Fetches who this account has blocked; changes then arrive as events. */
  private async loadBlocklist() {
    const ids = await this.connected().fetchBlocklist();
    this.events.blocked(ids.filter(Boolean).map((id) => jidNormalizedUser(id)), "set");
  }
  private update(state: ConnectionState) {
    this.state = state;
    this.events.connection(this.getConnectionState());
  }
  async connect() {
    if (!this.stopped) return;
    clearTimeout(this.reconnect);
    this.retries = 0;
    this.stopped = false;
    await this.start();
  }
  private async start() {
    const generation = ++this.generation;
    this.update({ status: this.retries ? "reconnecting" : "connecting" });
    try {
      const vault = await this.getVault();
      if (this.stopped || generation !== this.generation) return;
      const { state, saveCreds } = createAuth(vault);
      const version = await this.resolveVersion();
      if (this.stopped || generation !== this.generation) return;
      const socket = makeWASocket({
        version,
        auth: state,
        logger: this.logger,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 30000,
      });
      this.socket = socket;
      const active = () => !this.stopped && generation === this.generation;
      socket.ev.on("creds.update", () => {
        if (active()) {
          try {
            saveCreds();
          } catch {
            this.events.error("Could not persist WhatsApp credentials");
            void this.disconnect();
          }
        }
      });
      socket.ev.on("connection.update", (update) => {
        void (async () => {
          if (!active()) return;
          if (update.qr) {
            const qr = await QRCode.toDataURL(update.qr, {
              width: 280,
              margin: 2,
            });
            if (!active()) return;
            this.update({ status: "qr_required", qr });
            clearTimeout(this.qrExpiry);
            this.qrExpiry = setTimeout(() => {
              if (active() && this.state.status === "qr_required")
                this.update({
                  status: "connecting",
                  error: "QR expired. Waiting for a new code.",
                });
            }, 55000);
          }
          if (update.connection === "open") {
            clearTimeout(this.qrExpiry);
            this.retries = 0;
            this.update({
              status: "connected",
              account: socket.user?.id
                ? jidNormalizedUser(socket.user.id)
                : undefined,
            });
            // Group member lists name each LID's phone number, which labels
            // senders in stored group messages. listGroups records them.
            setTimeout(() => {
              if (active()) void this.listGroups().catch(() => {});
              if (active()) void this.loadBlocklist().catch(() => {});
            }, 5000);
          }
          if (update.connection === "close") {
            clearTimeout(this.qrExpiry);
            this.socket = undefined;
            const code = (
              update.lastDisconnect?.error as {
                output?: { statusCode: number };
              }
            )?.output?.statusCode;
            // A server-side version cutoff can happen within the cache window.
            if (code === 405) this.resolveVersion = createVersionResolver();
            if (
              code === DisconnectReason.loggedOut ||
              code === DisconnectReason.badSession ||
              code === DisconnectReason.multideviceMismatch
            ) {
              this.stopped = true;
              this.update({
                status: "auth_error",
                error:
                  "WhatsApp session is invalid. Reset the session and scan a new QR code.",
              });
              return;
            }
            if (code === DisconnectReason.connectionReplaced) {
              this.stopped = true;
              this.update({
                status: "disconnected",
                error: "Another WhatsApp session replaced this connection.",
              });
              return;
            }
            if (++this.retries > 8) {
              this.stopped = true;
              this.update({
                status: "disconnected",
                error: code === 405
                  ? "WhatsApp rejected the client version (405). Update Wagate and try again. Your saved session has not been reset."
                  : "Unable to reconnect. Check your network and try again.",
              });
              return;
            }
            this.update({
              status: "reconnecting",
              error: code === 405
                ? "WhatsApp rejected the client version (405). Retrying…"
                : "Connection interrupted. Retrying…",
            });
            this.reconnect = setTimeout(
              () => {
                void this.start();
              },
              code === DisconnectReason.restartRequired
                ? 500
                : Math.min(30000, 1000 * 2 ** (this.retries - 1)),
            );
          }
        })().catch(() => {
          this.events.error("WhatsApp connection update failed");
        });
      });
      socket.ev.on("messages.upsert", ({ messages, type }) => {
        if (!active()) return;
        this.receiveNames(messages);
        for (const raw of messages) {
          try {
            const message = normalizeMessage(raw, this.self());
            if (message) this.events.message(message, type === "notify");
            this.receiveReactions(raw);
          } catch {
            this.events.error("Could not store a WhatsApp message");
          }
        }
      });
      socket.ev.on("messages.reaction", (reactions) => {
        if (!active()) return;
        for (const r of reactions) {
          try {
            const reaction = normalizeReaction(r);
            if (reaction) this.events.reaction(reaction);
          } catch {
            this.events.error("Could not store a reaction");
          }
        }
      });
      // sendMessage resolves once the message is written to the socket. Only
      // these updates say whether WhatsApp took it and whether it arrived.
      socket.ev.on("messages.update", (updates) => {
        if (!active()) return;
        for (const update of updates) {
          try {
            const receipt = normalizeReceipt(update);
            if (receipt) this.events.receipt(receipt);
            const change = normalizeChange(update);
            if (change) this.events.change(change);
          } catch {
            this.events.error("Could not record a message receipt");
          }
        }
      });
      socket.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
        if (!active()) return;
        this.receiveContacts(contacts);
        this.receiveNames(messages);
        for (const chat of chats) this.receiveChat(chat, true);
        for (const raw of messages) {
          try {
            const message = normalizeMessage(raw, this.self());
            if (message) this.events.message(message, false);
            this.receiveReactions(raw);
          } catch {
            this.events.error("Could not store WhatsApp history");
          }
        }
      });
      socket.ev.on("chats.upsert", (chats) => {
        if (active()) for (const chat of chats) this.receiveChat(chat);
      });
      socket.ev.on("chats.update", (chats) => {
        if (active()) for (const chat of chats) this.receiveChat(chat);
      });
      // Saved names arrive from contact sync; Baileys also turns each incoming
      // message's push name into a contacts.update.
      socket.ev.on("contacts.upsert", (contacts) => {
        if (active()) this.receiveContacts(contacts);
      });
      socket.ev.on("contacts.update", (contacts) => {
        if (active()) this.receiveContacts(contacts);
      });
      socket.ev.on("presence.update", ({ id, presences }) => {
        if (!active() || !id) return;
        const states = ["available", "unavailable", "composing", "recording", "paused"] as const;
        for (const [participant, presence] of Object.entries(presences ?? {})) {
          const state = states.find((s) => s === presence?.lastKnownPresence);
          if (state)
            this.events.presence({
              chatId: jidNormalizedUser(id),
              participant: jidNormalizedUser(participant),
              state,
            });
        }
      });
      socket.ev.on("blocklist.set", ({ blocklist }) => {
        if (active())
          this.events.blocked(blocklist.filter(Boolean).map((id) => jidNormalizedUser(id)), "set");
      });
      socket.ev.on("blocklist.update", ({ blocklist, type }) => {
        if (active())
          this.events.blocked(blocklist.filter(Boolean).map((id) => jidNormalizedUser(id)), type);
      });
      socket.ev.on("lid-mapping.update", ({ lid, pn }) => {
        if (active()) this.receiveLinks([{ id: lid, phoneNumber: pn }]);
      });
    } catch (error) {
      if (generation === this.generation) {
        this.stopped = true;
        this.socket = undefined;
        this.update({
          status: "disconnected",
          error:
            error instanceof CredentialStoreError
              ? error.message
              : "Cannot start WhatsApp. Check OS credential-store access and local storage, then retry. Your session has not been reset.",
        });
      }
    }
  }
  private receiveChat(chat: Parameters<typeof normalizeChat>[0], history = false) {
    try {
      const update = normalizeChat(chat, history);
      if (update) this.events.chat(update);
    } catch {
      this.events.error("Could not store chat metadata");
    }
  }
  /**
   * Downloads account-state collections from scratch: saved contacts live in
   * critical_unblock_low, pins and archives in regular_low, mutes in
   * regular_high. That sync only
   * sends changes after the first pairing, so state synced before Wagate
   * stored it never arrives otherwise.
   */
  async resyncAccountState(
    collections: ("critical_unblock_low" | "regular_low" | "regular_high")[],
  ) {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    // No stored version makes WhatsApp return the whole collection, as it does
    // on first pairing.
    await socket.authState.keys.set({
      "app-state-sync-version": Object.fromEntries(
        collections.map((name) => [name, null]),
      ),
    });
    // Replayed as live changes: during an initial sync Baileys holds a chat's
    // pin or archive back until it sees that chat in the same sync.
    await socket.resyncAppState(collections, false);
  }
  private receiveContacts(contacts: Parameters<typeof normalizeContacts>[0]) {
    this.receiveLinks(contacts ?? []);
    try {
      const names = normalizeContacts(contacts ?? []);
      if (names.length) this.events.contacts(names);
    } catch {
      this.events.error("Could not store contact names");
    }
  }
  private receiveLinks(people: Parameters<typeof phoneLinks>[0]) {
    try {
      const links = phoneLinks(people);
      if (links.length) this.events.phones(links);
    } catch {
      this.events.error("Could not store contact names");
    }
  }
  /** Push names and phone numbers on a batch of messages, so group senders show who they are. */
  private receiveNames(messages: Parameters<typeof senderNames>[0][]) {
    try {
      const links = messages.flatMap(keyLinks);
      if (links.length) this.events.phones(links);
      const names = messages.flatMap(senderNames);
      if (names.length) this.events.contacts(names);
    } catch {
      this.events.error("Could not store contact names");
    }
  }
  async disconnect() {
    this.stopped = true;
    ++this.generation;
    clearTimeout(this.reconnect);
    clearTimeout(this.qrExpiry);
    this.socket?.end(undefined);
    this.socket = undefined;
    this.update({ status: "disconnected" });
  }
  async logout() {
    try {
      await this.socket?.logout();
    } finally {
      await this.disconnect();
      (await this.getVault()).clearPrefix("wa:");
    }
  }
  /** Our own account, by phone number and by LID, as quotes and reactions name it. */
  private self() {
    const user = this.socket?.user;
    return { id: user?.id, lid: user?.lid ?? undefined };
  }
  private receiveReactions(raw: WAMessage) {
    for (const reaction of historyReactions(raw)) this.events.reaction(reaction);
  }
  private connected() {
    const socket = this.socket;
    if (!socket || this.state.status !== "connected")
      throw new Error("WhatsApp is disconnected");
    return socket;
  }
  /** The key WhatsApp knows a stored message by. */
  private key(t: StoredMessage): proto.IMessageKey {
    const group = t.chatId.endsWith("@g.us");
    return {
      remoteJid: t.chatId,
      id: t.providerMessageId,
      fromMe: t.direction === "outgoing",
      ...(group && t.direction === "incoming" && t.senderId !== t.chatId
        ? { participant: t.senderId }
        : {}),
    };
  }
  /** A stored message rebuilt well enough to quote or download. */
  private rebuild(t: StoredMessage): WAMessage {
    const key = this.key(t);
    return {
      key,
      ...(key.participant ? { participant: key.participant } : {}),
      message: t.mediaSource
        ? proto.Message.decode(t.mediaSource)
        : { conversation: t.text ?? "" },
    };
  }
  private async send(chatId: string, content: AnyMessageContent, options?: SendOptions) {
    const socket = this.connected();
    const raw = await socket.sendMessage(
      chatId,
      content,
      options?.quoted ? { quoted: this.rebuild(options.quoted) } : {},
    );
    if (!raw) throw new Error("WhatsApp did not acknowledge the message");
    const message = normalizeMessage(raw, this.self());
    if (!message) throw new Error("WhatsApp returned an invalid message");
    message.status = "sent";
    return message;
  }
  async sendText(chatId: string, text: string, options?: SendOptions) {
    const link = options?.link;
    return this.send(
      chatId,
      {
        text,
        ...(options?.mentions?.length ? { mentions: options.mentions } : {}),
        // Null stops Baileys from looking the link up itself.
        linkPreview: link
          ? {
              "canonical-url": link.url,
              "matched-text": link.url,
              title: link.title,
              description: link.description,
              jpegThumbnail: link.thumbnail ? Buffer.from(link.thumbnail) : undefined,
            }
          : null,
      },
      options,
    );
  }
  async sendMedia(chatId: string, media: OutgoingMedia, options?: SendOptions) {
    const data = Buffer.from(media.data);
    const { mimetype } = media;
    const fileName = media.fileName || "file";
    const caption = media.caption
      ? {
          caption: media.caption,
          ...(options?.mentions?.length ? { mentions: options.mentions } : {}),
        }
      : {};
    let content: AnyMessageContent;
    if (/^image\/(jpeg|png|webp)$/.test(mimetype))
      content = { image: data, mimetype, ...caption };
    else if (mimetype === "video/mp4")
      content = { video: data, mimetype, ...caption };
    else if (/^audio\//.test(mimetype))
      content = {
        audio: data,
        mimetype,
        ...(media.voice ? { ptt: true } : {}),
        ...(media.seconds ? { seconds: Math.round(media.seconds) } : {}),
      };
    else
      content = {
        document: data,
        mimetype: mimetype || "application/octet-stream",
        fileName,
        ...caption,
      };
    return this.send(chatId, content, options);
  }
  async react(target: StoredMessage, emoji: string) {
    const socket = this.connected();
    await socket.sendMessage(target.chatId, {
      react: { text: emoji, key: this.key(target) },
    });
  }
  async markRead(targets: StoredMessage[]) {
    if (!targets.length) return;
    await this.connected().readMessages(targets.map((t) => this.key(t)));
  }
  async edit(target: StoredMessage, text: string) {
    await this.connected().sendMessage(target.chatId, { text, edit: this.key(target) });
  }
  async revoke(target: StoredMessage) {
    await this.connected().sendMessage(target.chatId, { delete: this.key(target) });
  }
  async forward(target: StoredMessage, chatId: string) {
    return this.send(chatId, { forward: this.rebuild(target) });
  }
  async setPresence(
    state: "available" | "unavailable" | "composing" | "paused",
    chatId?: string,
  ) {
    await this.connected().sendPresenceUpdate(state, chatId);
  }
  async watchPresence(chatId: string) {
    await this.connected().presenceSubscribe(chatId);
  }
  async profilePicture(chatId: string) {
    const socket = this.connected();
    let url: string | undefined;
    try {
      url = await socket.profilePictureUrl(chatId, "preview");
    } catch (error) {
      // No picture, or one this account may not see.
      const code = (error as { output?: { statusCode?: number } })?.output?.statusCode;
      if (code === 404 || code === 401 || code === 403) return null;
      throw error;
    }
    if (!url) return null;
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error("Profile picture could not be downloaded");
    const data = new Uint8Array(await response.arrayBuffer());
    if (!data.length || data.length > 512 * 1024) return null;
    return data;
  }
  thumbnail(target: StoredMessage) {
    return embeddedThumbnail(target.mediaSource);
  }
  async downloadMedia(target: StoredMessage) {
    if (!target.mediaSource) throw new Error("Media is unavailable for this message");
    const socket = this.socket;
    const buffer = await downloadMediaMessage(
      this.rebuild(target),
      "buffer",
      {},
      {
        logger: this.logger,
        // Media older than a few weeks leaves WhatsApp's servers; the sender's
        // phone can upload it again while this number is connected.
        reuploadRequest: (message) => {
          if (!socket || this.state.status !== "connected")
            throw new Error("Media expired. Connect WhatsApp to fetch it again.");
          return socket.updateMediaMessage(message);
        },
      },
    );
    return new Uint8Array(buffer);
  }
}
