import { useEffect, useRef, useState } from "react";
import { chatTitle, getActiveProfile, initials, request, type Chat } from "../lib/api";
import { avatarRetryAfter, createAvatarLoader } from "../lib/avatar-cache";
// Pictures are small, so they are kept as data URLs for as long as the app
// runs. Each is asked for once it scrolls into view; asking also lets the
// gateway look the picture up on WhatsApp when it has none stored yet.
const load = createAvatarLoader((chatId, profile) =>
  request<{ data: string | null }>(
    `/internal/chats/${encodeURIComponent(chatId)}/avatar`,
    "GET", undefined, profile,
  ),
);
/** A chat's profile picture, or its initials until one is known. */
export function Avatar({ chat }: { chat: Pick<Chat, "id" | "name" | "avatar"> }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const version = chat.avatar ?? null;
  const profile = getActiveProfile();
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return setVisible(true);
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible(entries.some((e) => e.isIntersecting));
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const retry = () => {
      if (live) timer = setTimeout(refresh, avatarRetryAfter);
    };
    const refresh = () => {
      void load(profile, chat.id, version).then(
        (next) => {
          if (!live) return;
          setUrl(next);
          if (!next) retry();
        },
        () => {
          if (!live) return;
          setUrl(null);
          retry();
        },
      );
    };
    refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [profile, chat.id, version, visible]);
  return (
    <span ref={ref} className={"avatar" + (url ? " has-photo" : "")}>
      {url ? <img src={url} alt="" onError={() => setUrl(null)} /> : initials(chatTitle(chat))}
    </span>
  );
}
