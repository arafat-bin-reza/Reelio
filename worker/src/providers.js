// Server-side copy of the URL rules in js/online.js (PROVIDERS). The server re-parses every added URL instead of
// trusting the client's embed data. Keep the regexes in sync with js/online.js when adding a provider.

const PROVIDERS = {
  youtube: {
    re: /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i,
    thumbnail: (id) => `https://img.youtube.com/vi/${id}/hqdefault.jpg`,
  },
  vimeo: { re: /vimeo\.com\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d+)/i },
  tiktok: { re: /tiktok\.com\/(?:@[\w.-]+\/video|embed(?:\/v2)?|v)\/(\d+)/i },
  facebook: {
    re: /(?:facebook\.com|fb\.com)\/(?:[^?#]*\/videos\/(?:[^/?#]+\/)?|watch\/?\?(?:.*&)?v=|video\.php\?(?:.*&)?v=|reel\/)(\d+)/i,
    href: (url) => {
      const v = url.searchParams.get('v');
      const path = /\/(?:watch|video\.php)/i.test(url.pathname) && v ? `/watch/?v=${encodeURIComponent(v)}` : url.pathname;
      return `https://www.facebook.com${path}`;
    },
  },
  instagram: { re: /instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/([\w-]+)/i },
  gdrive: {
    re: /(?:drive|docs)\.google\.com\/(?:file\/d\/|(?:open|uc)\?(?:.*&)?id=)([\w-]+)/i,
    thumbnail: (id) => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w480`,
  },
};

const SHORT_LINK_RE = /^(?:v[mt]\.tiktok\.com|www\.tiktok\.com\/t\/|fb\.watch)/i;

/** { url, embed: {provider, videoId, href?}|null, thumbnail } or null when the URL is not acceptable. */
export function parseVideoUrl(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > 2000) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  for (const [provider, def] of Object.entries(PROVIDERS)) {
    const m = text.match(def.re);
    if (!m) continue;
    const embed = { provider, videoId: m[1] };
    if (def.href) embed.href = def.href(url);
    return { url: text, embed, thumbnail: def.thumbnail ? def.thumbnail(m[1]) : null };
  }
  if (SHORT_LINK_RE.test(url.host + url.pathname)) return null;
  return { url: url.href, embed: null, thumbnail: null };
}
