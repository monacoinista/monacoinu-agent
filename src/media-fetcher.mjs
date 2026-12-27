import { sanitizeUntrustedText } from './safety.mjs';

export const DEFAULT_MEDIA_ALLOWED_HOSTS = Object.freeze([
  'i.imgur.com',
  'card.mona.jp',
  'monachaya.party',
  'monacotto.monatoka.com',
  'monacharat.komikikaku.com',
]);

export const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const NSFW_TAG_RE = /(nsfw|r-?18|18禁|アダルト)/i;

const DIRECT_IMAGE_PATH_RE = /\.(png|jpe?g|webp|gif)$/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'」』）)]+/gi;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function normalizeAllowedSet(allowedHosts) {
  const list = Array.isArray(allowedHosts) && allowedHosts.length
    ? allowedHosts
    : DEFAULT_MEDIA_ALLOWED_HOSTS;
  return new Set(list.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean));
}

function isIpOrLocalhost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.startsWith('[') && h.endsWith(']')) return true; // IPv6 literal
  if (IPV4_LITERAL_RE.test(h)) return true;
  return false;
}

export function isAllowedMediaUrl(rawUrl, allowedHosts = DEFAULT_MEDIA_ALLOWED_HOSTS) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port) return false;
  const host = u.hostname.toLowerCase();
  if (isIpOrLocalhost(host)) return false;
  const allowedSet = normalizeAllowedSet(allowedHosts);
  return allowedSet.has(host);
}

function trimTrailingPunct(url) {
  return String(url || '').replace(/[.,、。！？!?;:]+$/, '');
}

export function extractMediaRefs(posts = [], allowedHosts = DEFAULT_MEDIA_ALLOWED_HOSTS) {
  const imageUrls = [];
  const seenImages = new Set();
  const monacardAssets = [];
  const seenAssets = new Set();
  let hasUnfetchedImageLinks = false;

  const recent = (Array.isArray(posts) ? posts : []).slice(-6).reverse();
  for (const post of recent) {
    const text = String(post?.text || '');
    const matches = text.match(URL_IN_TEXT_RE) || [];
    for (const raw of matches) {
      const candidate = trimTrailingPunct(raw);
      let u;
      try {
        u = new URL(candidate);
      } catch {
        continue;
      }
      const host = u.hostname.toLowerCase();
      if (host === 'card.mona.jp') {
        const asset = String(u.searchParams.get('asset') || '').trim();
        if (asset && /^[0-9A-Za-z._-]+$/.test(asset) && !seenAssets.has(asset)) {
          if (monacardAssets.length < 4) {
            seenAssets.add(asset);
            monacardAssets.push(asset);
          }
          continue;
        }
      }

      if (DIRECT_IMAGE_PATH_RE.test(u.pathname)) {
        if (isAllowedMediaUrl(candidate, allowedHosts)) {
          if (!seenImages.has(candidate) && imageUrls.length < 4) {
            seenImages.add(candidate);
            imageUrls.push(candidate);
          }
        } else {
          hasUnfetchedImageLinks = true;
        }
      }
    }
  }

  return { imageUrls, monacardAssets, hasUnfetchedImageLinks };
}

export async function fetchMonacardDetails(
  assets = [],
  { allowedHosts = DEFAULT_MEDIA_ALLOWED_HOSTS, fetchImpl = fetch, timeoutMs = 5000 } = {}
) {
  const cleanAssets = [...new Set((assets || []).map((a) => String(a || '').trim()).filter(Boolean))].slice(0, 4);
  if (!cleanAssets.length) return [];

  const url = `https://card.mona.jp/api/card_detail?assets=${encodeURIComponent(cleanAssets.join(','))}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (res.status !== 200) return [];
    const json = await res.json();
    const list = Array.isArray(json) ? json : json?.details || json?.data || [];
    return list
      .filter((d) => d && typeof d === 'object')
      .slice(0, 4)
      .map((d) => {
        const tag = sanitizeUntrustedText(d.tag || '', 60);
        const isNsfw = NSFW_TAG_RE.test(tag);
        const rawImg = String(d.imgur_url || d.image_url || '').trim();
        const safeImg = !isNsfw && rawImg && isAllowedMediaUrl(rawImg, allowedHosts) ? rawImg : '';
        return {
          asset: sanitizeUntrustedText(d.asset || d.asset_common_name || '', 60),
          cardName: sanitizeUntrustedText(d.card_name || d.asset_common_name || '', 80),
          ownerName: sanitizeUntrustedText(d.owner_name || '', 60),
          tag,
          description: sanitizeUntrustedText(d.add_description || d.description || '', 120),
          isNsfw,
          imageUrl: safeImg,
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSafeImage(
  rawUrl,
  {
    allowedHosts = DEFAULT_MEDIA_ALLOWED_HOSTS,
    maxBytes = 4 * 1024 * 1024,
    timeoutMs = 8000,
    fetchImpl = fetch,
    maxRedirects = 2,
  } = {}
) {
  let currentUrl = String(rawUrl || '').trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isAllowedMediaUrl(currentUrl, allowedHosts)) {
      return { ok: false, reason: 'disallowed_host' };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { Accept: 'image/png, image/jpeg, image/webp, image/gif' },
        redirect: 'manual',
        signal: ctrl.signal,
      });
    } catch {
      return { ok: false, reason: 'network_error' };
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      if (hop >= maxRedirects) return { ok: false, reason: 'too_many_redirects' };
      const loc = res.headers?.get?.('location') || '';
      if (!loc) return { ok: false, reason: 'redirect_without_location' };
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return { ok: false, reason: 'invalid_redirect' };
      }
      continue;
    }

    if (res.status !== 200) {
      return { ok: false, reason: `http_${res.status}` };
    }

    const rawMime = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const mimeType = rawMime.split(';')[0].trim();
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
      return { ok: false, reason: 'disallowed_mime' };
    }

    const clHeader = res.headers?.get?.('content-length');
    if (clHeader !== null && clHeader !== undefined && clHeader !== '') {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        return { ok: false, reason: 'too_large' };
      }
    }

    let buf;
    try {
      buf = await res.arrayBuffer();
    } catch {
      return { ok: false, reason: 'read_error' };
    }
    if (!buf || buf.byteLength === 0) {
      return { ok: false, reason: 'empty_body' };
    }
    if (buf.byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }

    return {
      ok: true,
      mimeType,
      dataBase64: Buffer.from(buf).toString('base64'),
      sourceHost: new URL(currentUrl).hostname.toLowerCase(),
    };
  }
  return { ok: false, reason: 'too_many_redirects' };
}

export async function collectThreadMedia(
  posts = [],
  {
    enableVision = true,
    allowedHosts = DEFAULT_MEDIA_ALLOWED_HOSTS,
    maxImages = 2,
    maxBytes = 4 * 1024 * 1024,
    fetchImpl = fetch,
  } = {}
) {
  const refs = extractMediaRefs(posts, allowedHosts);
  if (!enableVision) {
    return {
      images: [],
      monacards: [],
      hasUnfetchedImageLinks:
        refs.hasUnfetchedImageLinks || refs.imageUrls.length > 0 || refs.monacardAssets.length > 0,
    };
  }

  let hasUnfetchedImageLinks = refs.hasUnfetchedImageLinks;
  const monacards = refs.monacardAssets.length
    ? await fetchMonacardDetails(refs.monacardAssets, { allowedHosts, fetchImpl })
    : [];

  if (refs.monacardAssets.length > 0 && monacards.length === 0) {
    hasUnfetchedImageLinks = true;
  }

  const candidateUrls = [];
  const seen = new Set();
  const pushCandidate = (url) => {
    if (url && !seen.has(url)) {
      seen.add(url);
      candidateUrls.push(url);
    }
  };
  for (const url of refs.imageUrls) pushCandidate(url);
  for (const card of monacards) {
    if (card.isNsfw) {
      hasUnfetchedImageLinks = true;
      continue;
    }
    if (card.imageUrl) {
      pushCandidate(card.imageUrl);
    } else {
      hasUnfetchedImageLinks = true;
    }
  }

  const images = [];
  for (const url of candidateUrls) {
    if (images.length >= maxImages) {
      hasUnfetchedImageLinks = true;
      break;
    }
    const fetched = await fetchSafeImage(url, { allowedHosts, maxBytes, fetchImpl });
    if (fetched.ok) {
      images.push({
        mimeType: fetched.mimeType,
        dataBase64: fetched.dataBase64,
        sourceHost: fetched.sourceHost,
      });
    } else {
      hasUnfetchedImageLinks = true;
    }
  }

  return { images, monacards, hasUnfetchedImageLinks };
}
