type FetchPicture = (chatId: string, profile: string) => Promise<{ data: string | null }>;

export const avatarRetryAfter = 30_000;

/** Share photo requests between the chat list and the conversation header. */
export function createAvatarLoader(fetchPicture: FetchPicture, now = Date.now) {
  const cache = new Map<string, { result: Promise<string | null>; expiresAt: number }>();
  return (profile: string, chatId: string, version: number | null) => {
    const key = profile + "\n" + chatId + "\n" + (version ?? "");
    let known = cache.get(key);
    if (!known || now() >= known.expiresAt) {
      const entry = {
        expiresAt: Infinity,
        result: fetchPicture(chatId, profile).then((r) => {
          // A null response may mean the background lookup has not run yet,
          // or WhatsApp was disconnected. Let a later request try again.
          if (!r.data) entry.expiresAt = now() + avatarRetryAfter;
          return r.data ? "data:image/jpeg;base64," + r.data : null;
        }),
      };
      known = entry;
      cache.set(key, known);
      known.result.catch(() => cache.delete(key));
    }
    return known.result;
  };
}
