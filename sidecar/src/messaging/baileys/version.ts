import {
  DEFAULT_CONNECTION_CONFIG,
  fetchLatestWaWebVersion,
  type WAVersion,
} from "@whiskeysockets/baileys";

// WhatsApp can retire a revision before Baileys publishes its next release.
// Resolve from WhatsApp itself; cache only successful lookups for one hour.
export function createVersionResolver(
  fetchVersion = fetchLatestWaWebVersion,
  now = Date.now,
) {
  let cached: { version: WAVersion; expires: number } | undefined;
  return async (): Promise<WAVersion> => {
    if (cached && now() < cached.expires) return cached.version;
    try {
      const result = await fetchVersion({ signal: AbortSignal.timeout(5000) });
      if (result.isLatest && result.version.length === 3 &&
          result.version.every((n) => Number.isSafeInteger(n) && n >= 0)) {
        cached = { version: result.version, expires: now() + 60 * 60 * 1000 };
        return cached.version;
      }
    } catch {
      // A failed lookup must still permit connecting with the release default.
    }
    return cached?.version ?? DEFAULT_CONNECTION_CONFIG.version;
  };
}
