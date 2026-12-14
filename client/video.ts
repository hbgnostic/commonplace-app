/**
 * video.ts — recognises YouTube and Vimeo links and builds privacy-friendly embed URLs.
 *
 * Nothing is loaded from the video site until the user presses play: no thumbnail, no player.
 * YouTube embeds use youtube-nocookie.com; Vimeo embeds use dnt=1 (do not track).
 */
export interface Video { provider: "YouTube" | "Vimeo"; id: string; start: number; embed: string }

/** "90", "90s", "1m30s", "1h2m3s" → seconds. */
function seconds(t: string | null): number {
  if (!t) return 0;
  if (/^\d+$/.test(t)) return Number(t);
  const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

export function parseVideo(raw: string): Video | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  let id = "";
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v") ?? "";
    else { const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/); if (m) id = m[1]; }
  }
  if (/^[A-Za-z0-9_-]{6,20}$/.test(id)) {
    const start = seconds(u.searchParams.get("t") ?? u.searchParams.get("start"));
    const q = new URLSearchParams({ autoplay: "1", rel: "0" });
    if (start) q.set("start", String(start));
    return { provider: "YouTube", id, start, embed: `https://www.youtube-nocookie.com/embed/${id}?${q}` };
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const m = u.pathname.match(/\/(?:video\/)?(\d{5,12})(?:\/|$)/);
    if (m) return { provider: "Vimeo", id: m[1], start: 0, embed: `https://player.vimeo.com/video/${m[1]}?autoplay=1&dnt=1` };
  }
  return null;
}
