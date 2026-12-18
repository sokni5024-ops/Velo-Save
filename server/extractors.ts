import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Platform, ResolvedVideo, VideoFormatOption } from '../src/types.ts';
import {
  assertPublicUrl,
  buildBrandedFilename,
  detectAndValidateUserUrl,
  safeFetch,
  sanitizeFilename,
  type RenameOptions,
} from './security.ts';
import {
  extractYoutubeMedia,
  isConfiguredCobaltMediaUrl,
  type AmpxLazyTicket,
  type NotubeLazyTicket,
} from './youtubeExtractor.ts';

export interface DownloadTicket {
  id: string;
  mediaUrl: string;
  audioUrl?: string;
  lazyAmpx?: AmpxLazyTicket;
  lazyNotube?: NotubeLazyTicket;
  thumbUrl?: string;
  headers: Record<string, string>;
  filename: string;
  mimeType: string;
  platform: Platform;
  createdAt: number;
}

const TICKET_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_TICKETS = 5000;
const ticketStore = new Map<string, DownloadTicket>();

const TRUSTED_MEDIA_CDN_SUFFIXES = [
  'douyinvod.com',
  'douyinpic.com',
  'douyinstatic.com',
  'douyin.com',
  'iesdouyin.com',
  'byteimg.com',
  'bytecdn.cn',
  'bytedance.com',
  'bytescm.com',
  'ibytedtos.com',
  'huoshanstatic.com',
  'pstatp.com',
  'zjcdn.com',
  'ixigua.com',
  'amemv.com',
  'snssdk.com',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokv.com',
  'muscdn.com',
  'fbcdn.net',
  'fbsbx.com',
  'googlevideo.com',
  'ytimg.com',
  'ggpht.com',
  'notube.net',
  'notube.lol',
  'amp4.cc',
  'amp3.cc',
  'ampx.cc',
  'akamaized.net',
  '163.com',
  '126.net',
];

export function isTrustedMediaCdnUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    if (isConfiguredCobaltMediaUrl(rawUrl)) return true;
    const host = parsed.hostname.toLowerCase();
    return TRUSTED_MEDIA_CDN_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    );
  } catch {
    return false;
  }
}

function getServerlessDefaultHeaders(platform: Platform): Record<string, string> {
  if (platform === 'douyin') {
    return { 'User-Agent': DESKTOP_UA, Referer: 'https://www.douyin.com/' };
  }
  if (platform === 'tiktok') {
    return { 'User-Agent': DESKTOP_UA, Referer: 'https://www.tiktok.com/' };
  }
  if (platform === 'facebook') {
    return { 'User-Agent': DESKTOP_UA, Referer: 'https://www.facebook.com/' };
  }
  return { 'User-Agent': DESKTOP_UA };
}

export function encodeStatelessTicket(
  input: Omit<DownloadTicket, 'id' | 'createdAt'>,
  createdAt = Date.now()
): string | null {
  if (!isTrustedMediaCdnUrl(input.mediaUrl)) return null;
  const safeThumb =
    input.thumbUrl && isTrustedMediaCdnUrl(input.thumbUrl) ? input.thumbUrl : undefined;
  const nt =
    input.lazyNotube &&
    /^\d{1,4}$/.test(input.lazyNotube.srv) &&
    (input.lazyNotube.format === 'mp4hd' ||
      input.lazyNotube.format === 'mp4' ||
      input.lazyNotube.format === 'm4a')
      ? {
          s: input.lazyNotube.srv,
          u: input.lazyNotube.sourceUrl,
          fmt: input.lazyNotube.format,
          n: input.lazyNotube.nameMp4,
          k: input.lazyNotube.token,
        }
      : undefined;
  const ax =
    input.lazyAmpx &&
    (input.lazyAmpx.host === 'https://amp4.cc' || input.lazyAmpx.host === 'https://amp3.cc') &&
    (input.lazyAmpx.mediaType === 'video' || input.lazyAmpx.mediaType === 'audio') &&
    (input.lazyAmpx.format === 'mp4' || input.lazyAmpx.format === 'm4a')
      ? {
          h: input.lazyAmpx.host,
          u: input.lazyAmpx.sourceUrl,
          t: input.lazyAmpx.mediaType,
          f: input.lazyAmpx.format,
          q: input.lazyAmpx.quality,
        }
      : undefined;
  const payload = {
    u: input.mediaUrl,
    ...(safeThumb ? { t: safeThumb } : {}),
    ...(ax ? { ax } : {}),
    ...(nt ? { nt } : {}),
    f: sanitizeFilename(input.filename) || 'VeloSave_video.mp4',
    m: input.mimeType || 'video/mp4',
    p: input.platform,
    c: createdAt,
  };
  return `vs1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

export function decodeStatelessTicket(id: string): DownloadTicket | null {
  if (!id.startsWith('vs1.')) return null;
  try {
    const raw = Buffer.from(id.slice(4), 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as {
      u?: unknown;
      t?: unknown;
      ax?: {
        h?: unknown;
        u?: unknown;
        t?: unknown;
        f?: unknown;
        q?: unknown;
      };
      nt?: {
        s?: unknown;
        u?: unknown;
        fmt?: unknown;
        n?: unknown;
        k?: unknown;
      };
      f?: unknown;
      m?: unknown;
      p?: unknown;
      c?: unknown;
    };
    if (
      typeof parsed.u !== 'string' ||
      !isTrustedMediaCdnUrl(parsed.u) ||
      typeof parsed.c !== 'number' ||
      !Number.isFinite(parsed.c)
    ) {
      return null;
    }
    if (Date.now() - parsed.c > TICKET_TTL_MS) {
      return null;
    }
    const platform: Platform =
      parsed.p === 'youtube' ||
      parsed.p === 'facebook' ||
      parsed.p === 'tiktok' ||
      parsed.p === 'douyin'
        ? parsed.p
        : 'douyin';
    const thumbUrl =
      typeof parsed.t === 'string' && isTrustedMediaCdnUrl(parsed.t) ? parsed.t : undefined;

    let lazyAmpx: AmpxLazyTicket | undefined;
    if (
      parsed.ax &&
      (parsed.ax.h === 'https://amp4.cc' || parsed.ax.h === 'https://amp3.cc') &&
      typeof parsed.ax.u === 'string' &&
      (parsed.ax.t === 'video' || parsed.ax.t === 'audio') &&
      (parsed.ax.f === 'mp4' || parsed.ax.f === 'm4a') &&
      (parsed.ax.q === '1080p' ||
        parsed.ax.q === '720p' ||
        parsed.ax.q === '480p' ||
        parsed.ax.q === '360p' ||
        parsed.ax.q === '128k')
    ) {
      const check = detectAndValidateUserUrl(parsed.ax.u);
      if (check.valid && check.platform === 'youtube') {
        lazyAmpx = {
          host: parsed.ax.h,
          sourceUrl: parsed.ax.u,
          mediaType: parsed.ax.t,
          format: parsed.ax.f,
          quality: parsed.ax.q,
        };
      }
    }

    let lazyNotube: NotubeLazyTicket | undefined;
    if (
      parsed.nt &&
      typeof parsed.nt.s === 'string' &&
      /^\d{1,4}$/.test(parsed.nt.s) &&
      typeof parsed.nt.u === 'string' &&
      (parsed.nt.fmt === 'mp4hd' || parsed.nt.fmt === 'mp4' || parsed.nt.fmt === 'm4a') &&
      typeof parsed.nt.n === 'string' &&
      typeof parsed.nt.k === 'string'
    ) {
      const check = detectAndValidateUserUrl(parsed.nt.u);
      if (check.valid && check.platform === 'youtube') {
        lazyNotube = {
          srv: parsed.nt.s,
          sourceUrl: parsed.nt.u,
          format: parsed.nt.fmt,
          nameMp4: parsed.nt.n,
          token: parsed.nt.k,
        };
      }
    }

    return {
      id,
      mediaUrl: parsed.u,
      lazyAmpx,
      lazyNotube,
      thumbUrl,
      headers: getServerlessDefaultHeaders(platform),
      filename:
        typeof parsed.f === 'string' ? sanitizeFilename(parsed.f) || 'VeloSave_video.mp4' : 'VeloSave_video.mp4',
      mimeType: typeof parsed.m === 'string' && parsed.m.length < 64 ? parsed.m : 'video/mp4',
      platform,
      createdAt: parsed.c,
    };
  } catch {
    return null;
  }
}

function pruneTickets(): void {
  const now = Date.now();
  for (const [id, ticket] of ticketStore.entries()) {
    if (now - ticket.createdAt > TICKET_TTL_MS) {
      ticketStore.delete(id);
    }
  }
  while (ticketStore.size >= MAX_TICKETS) {
    const oldestKey = ticketStore.keys().next().value;
    if (!oldestKey) break;
    ticketStore.delete(oldestKey);
  }
}

export function createTicket(input: Omit<DownloadTicket, 'id' | 'createdAt'>): string {
  pruneTickets();
  const createdAt = Date.now();
  const statelessId =
    !input.audioUrl && (process.env.VERCEL === '1' || process.env.VERCEL === 'true')
      ? encodeStatelessTicket(input, createdAt)
      : null;
  const id = statelessId || crypto.randomUUID();
  ticketStore.set(id, {
    ...input,
    id,
    createdAt,
  });
  return id;
}

export function getTicket(id: string): DownloadTicket | null {
  if (!id || typeof id !== 'string') return null;
  const ticket = ticketStore.get(id);
  if (ticket) {
    if (Date.now() - ticket.createdAt > TICKET_TTL_MS) {
      ticketStore.delete(id);
      return null;
    }
    return ticket;
  }
  if (id.startsWith('vs1.')) {
    return decodeStatelessTicket(id);
  }
  return null;
}

export interface CachedDouyinMedia {
  awemeId: string;
  title: string;
  author?: string;
  durationSec?: number;
  thumbUrl?: string;
  hdUrl: string;
  hdSizeBytes?: number;
  sdUrl?: string;
  sdSizeBytes?: number;
  audioUrl?: string;
  cachedAt: number;
}

const MAX_DOUYIN_MEDIA_CACHE = 5000;
const DOUYIN_MEDIA_TTL_MS = 30 * 60 * 1000;
const douyinMediaCache = new Map<string, CachedDouyinMedia>();

export function seedDouyinMediaCache(
  items: Array<Omit<CachedDouyinMedia, 'cachedAt'>>
): void {
  const now = Date.now();
  for (const [key, val] of douyinMediaCache.entries()) {
    if (now - val.cachedAt > DOUYIN_MEDIA_TTL_MS) {
      douyinMediaCache.delete(key);
    }
  }
  for (const item of items) {
    if (!item.awemeId || !item.hdUrl) continue;
    douyinMediaCache.set(item.awemeId, { ...item, cachedAt: now });
  }
  while (douyinMediaCache.size > MAX_DOUYIN_MEDIA_CACHE) {
    const oldestKey = douyinMediaCache.keys().next().value;
    if (!oldestKey) break;
    douyinMediaCache.delete(oldestKey);
  }
}

function getCachedDouyinMedia(awemeId: string): CachedDouyinMedia | null {
  const entry = douyinMediaCache.get(awemeId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > DOUYIN_MEDIA_TTL_MS) {
    douyinMediaCache.delete(awemeId);
    return null;
  }
  return entry;
}

function formatBytesToMb(bytes?: number | string | null): string | undefined {
  if (!bytes) return undefined;
  const num = typeof bytes === 'string' ? Number(bytes) : bytes;
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const mb = num / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(num / 1024)} KB`;
}

function decodeHtmlAndJsonUrl(raw: string): string {
  return raw
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003D/gi, '=')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .trim();
}

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1';

async function resolveYoutube(url: string, itemId: string): Promise<ResolvedVideo> {
  const extracted = await extractYoutubeMedia(url);
  const { title, author, durationSec, thumbUrl, candidates, userAgent } = extracted;

  const formats: VideoFormatOption[] = [];
  for (const item of candidates) {
    try {
      await assertPublicUrl(item.mediaUrl);
      if (item.audioUrl) {
        await assertPublicUrl(item.audioUrl);
      }
      const branded = buildBrandedFilename('youtube', title, item.ext, item.quality);
      const ticketId = createTicket({
        mediaUrl: item.mediaUrl,
        audioUrl: item.audioUrl,
        lazyAmpx: item.lazyAmpx,
        lazyNotube: item.lazyNotube,
        thumbUrl,
        headers: {
          'User-Agent': userAgent || DESKTOP_UA,
          Referer: 'https://www.youtube.com/',
        },
        filename: branded,
        mimeType: item.mimeType,
        platform: 'youtube',
      });
      formats.push({
        quality: item.quality,
        label: item.label,
        ext: item.ext,
        filename: branded,
        ticketId,
        filesizeLabel: item.filesizeLabel,
      });
    } catch {
      // Skip invalid URL
    }
  }

  if (formats.length === 0) {
    throw new Error('រកមិនឃើញទម្រង់វីដេអូដែលអាចទាញយកបានទេ');
  }

  const primaryFilename = buildBrandedFilename('youtube', title, formats[0].ext, formats[0].quality);
  return {
    id: itemId,
    sourceUrl: url,
    platform: 'youtube',
    title,
    author,
    durationSec,
    thumbnailUrl: thumbUrl ? `/api/thumb?id=${formats[0].ticketId}` : undefined,
    brandedFilename: primaryFilename,
    formats,
    status: 'ready',
  };
}

async function resolveTikWm(url: string, platform: 'tiktok' | 'douyin', itemId: string): Promise<ResolvedVideo | null> {
  try {
    const body = new URLSearchParams({ url, hd: '1' }).toString();
    const { response } = await safeFetch('https://www.tikwm.com/api/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
      },
      body,
      timeoutMs: 18000,
    });

    if (!response.ok) return null;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) return null;
    const json = (await response.json()) as {
      code?: number;
      data?: {
        id?: string;
        title?: string;
        cover?: string;
        origin_cover?: string;
        duration?: number;
        hdplay?: string;
        play?: string;
        music?: string;
        size?: number;
        hd_size?: number;
        author?: { nickname?: string; unique_id?: string };
      };
    };

    if (json.code !== 0 || !json.data) return null;
    const d = json.data;
    const normalizeMedia = (u?: string): string | undefined => {
      if (!u) return undefined;
      if (u.startsWith('http://') || u.startsWith('https://')) return u;
      if (u.startsWith('/')) return `https://www.tikwm.com${u}`;
      return undefined;
    };

    const hdUrl = normalizeMedia(d.hdplay);
    const sdUrl = normalizeMedia(d.play);
    const musicUrl = normalizeMedia(d.music);
    const thumbUrl = normalizeMedia(d.cover || d.origin_cover);
    const title = d.title?.trim() || `${platform === 'douyin' ? 'Douyin' : 'TikTok'}_${d.id || 'video'}`;
    const author = d.author?.nickname || d.author?.unique_id;

    const candidates: Array<{
      quality: string;
      label: string;
      ext: string;
      mimeType: string;
      mediaUrl: string;
      filesizeLabel?: string;
    }> = [];

    if (hdUrl) {
      candidates.push({
        quality: 'HD',
        label: 'MP4 · HD គ្មាន Watermark',
        ext: 'mp4',
        mimeType: 'video/mp4',
        mediaUrl: hdUrl,
        filesizeLabel: formatBytesToMb(d.hd_size),
      });
    }
    if (sdUrl && sdUrl !== hdUrl) {
      candidates.push({
        quality: 'SD',
        label: 'MP4 · SD គ្មាន Watermark',
        ext: 'mp4',
        mimeType: 'video/mp4',
        mediaUrl: sdUrl,
        filesizeLabel: formatBytesToMb(d.size),
      });
    }
    if (musicUrl) {
      candidates.push({
        quality: 'audio',
        label: 'MP3 · សំឡេងសុទ្ធ (Audio)',
        ext: 'mp3',
        mimeType: 'audio/mpeg',
        mediaUrl: musicUrl,
      });
    }

    if (candidates.length === 0) return null;

    const formats: VideoFormatOption[] = [];
    for (const c of candidates) {
      try {
        await assertPublicUrl(c.mediaUrl);
        const branded = buildBrandedFilename(platform, title, c.ext, c.quality);
        const ticketId = createTicket({
          mediaUrl: c.mediaUrl,
          thumbUrl,
          headers: {
            'User-Agent': DESKTOP_UA,
            Referer: platform === 'douyin' ? 'https://www.douyin.com/' : 'https://www.tiktok.com/',
          },
          filename: branded,
          mimeType: c.mimeType,
          platform,
        });
        formats.push({
          quality: c.quality,
          label: c.label,
          ext: c.ext,
          filename: branded,
          ticketId,
          filesizeLabel: c.filesizeLabel,
        });
      } catch {
        // Ignore unsafe/invalid candidate URL
      }
    }

    if (formats.length === 0) return null;

    return {
      id: itemId,
      sourceUrl: url,
      platform,
      title,
      author,
      durationSec: d.duration,
      thumbnailUrl: thumbUrl ? `/api/thumb?id=${formats[0].ticketId}` : undefined,
      brandedFilename: buildBrandedFilename(platform, title, formats[0].ext, formats[0].quality),
      formats,
      status: 'ready',
    };
  } catch {
    return null;
  }
}

async function resolveTiktokDirect(url: string, itemId: string): Promise<ResolvedVideo | null> {
  try {
    const { response } = await safeFetch(url, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeoutMs: 15000,
    });
    if (!response.ok) return null;
    const setCookie = response.headers.get('set-cookie') || '';
    const html = await response.text();
    const $ = cheerio.load(html);
    const jsonText = $('#__UNIVERSAL_DATA_FOR_REHYDRATION__').text();
    if (!jsonText) return null;

    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const defaultScope = (parsed.__DEFAULT_SCOPE__ ?? {}) as Record<string, unknown>;
    const detail = (defaultScope['webapp.video-detail'] ?? {}) as {
      itemInfo?: {
        itemStruct?: {
          desc?: string;
          author?: { nickname?: string; uniqueId?: string };
          video?: {
            duration?: number;
            cover?: string;
            playAddr?: string;
            downloadAddr?: string;
          };
        };
      };
    };

    const item = detail.itemInfo?.itemStruct;
    const playUrl = item?.video?.playAddr || item?.video?.downloadAddr;
    if (!playUrl) return null;

    await assertPublicUrl(playUrl);
    const title = item?.desc?.trim() || 'TikTok_video';
    const thumbUrl = item?.video?.cover;
    const branded = buildBrandedFilename('tiktok', title, 'mp4', 'HD');
    const ticketId = createTicket({
      mediaUrl: playUrl,
      thumbUrl,
      headers: {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://www.tiktok.com/',
        ...(setCookie ? { Cookie: setCookie.split(',').map((c) => c.split(';')[0]).join('; ') } : {}),
      },
      filename: branded,
      mimeType: 'video/mp4',
      platform: 'tiktok',
    });

    return {
      id: itemId,
      sourceUrl: url,
      platform: 'tiktok',
      title,
      author: item?.author?.nickname || item?.author?.uniqueId,
      durationSec: item?.video?.duration,
      thumbnailUrl: thumbUrl ? `/api/thumb?id=${ticketId}` : undefined,
      brandedFilename: branded,
      formats: [
        {
          quality: 'HD',
          label: 'MP4 · គុណភាពដើម',
          ext: 'mp4',
          filename: branded,
          ticketId,
        },
      ],
      status: 'ready',
    };
  } catch {
    return null;
  }
}

export async function buildResolvedFromCachedDouyin(
  url: string,
  cached: Omit<CachedDouyinMedia, 'cachedAt'>,
  itemId: string = crypto.randomUUID(),
  renameOptions?: RenameOptions
): Promise<ResolvedVideo | null> {
  const title = cached.title?.trim() || `Douyin_${cached.awemeId}`;
  const formats: VideoFormatOption[] = [];
  const entries: Array<{
    quality: string;
    label: string;
    ext: string;
    mimeType: string;
    mediaUrl: string;
    filesizeLabel?: string;
  }> = [
    {
      quality: 'HD',
      label: 'MP4 · គ្មាន Watermark',
      ext: 'mp4',
      mimeType: 'video/mp4',
      mediaUrl: cached.hdUrl,
      filesizeLabel: formatBytesToMb(cached.hdSizeBytes),
    },
  ];
  if (cached.sdUrl && cached.sdUrl !== cached.hdUrl) {
    entries.push({
      quality: 'SD',
      label: 'MP4 · SD លឿន',
      ext: 'mp4',
      mimeType: 'video/mp4',
      mediaUrl: cached.sdUrl,
      filesizeLabel: formatBytesToMb(cached.sdSizeBytes),
    });
  }
  if (cached.audioUrl) {
    entries.push({
      quality: 'audio',
      label: 'MP3 · សំឡេងសុទ្ធ (Audio)',
      ext: 'mp3',
      mimeType: 'audio/mpeg',
      mediaUrl: cached.audioUrl,
    });
  }

  for (const entry of entries) {
    try {
      await assertPublicUrl(entry.mediaUrl);
      const branded = buildBrandedFilename('douyin', title, entry.ext, entry.quality, renameOptions);
      const ticketId = createTicket({
        mediaUrl: entry.mediaUrl,
        thumbUrl: cached.thumbUrl,
        headers: {
          'User-Agent': DESKTOP_UA,
          Referer: 'https://www.douyin.com/',
        },
        filename: branded,
        mimeType: entry.mimeType,
        platform: 'douyin',
      });
      formats.push({
        quality: entry.quality,
        label: entry.label,
        ext: entry.ext,
        filename: branded,
        ticketId,
        filesizeLabel: entry.filesizeLabel,
      });
    } catch {
      // Skip invalid cached URL
    }
  }

  if (formats.length === 0) return null;

  return {
    id: itemId,
    sourceUrl: url,
    platform: 'douyin',
    title,
    author: cached.author,
    durationSec: cached.durationSec,
    thumbnailUrl: cached.thumbUrl ? `/api/thumb?id=${formats[0].ticketId}` : undefined,
    brandedFilename: formats[0].filename,
    formats,
    status: 'ready',
  };
}

async function resolveDouyinDirect(url: string, itemId: string): Promise<ResolvedVideo | null> {
  try {
    let awemeId =
      url.match(/\/video\/(\d+)/)?.[1] ||
      url.match(/[?&]modal_id=(\d+)/)?.[1] ||
      url.match(/[?&]vid=(\d+)/)?.[1] ||
      '';

    if (!awemeId) {
      const { finalUrl } = await safeFetch(url, {
        headers: { 'User-Agent': MOBILE_UA },
        timeoutMs: 12000,
      });
      const idMatch = finalUrl.match(/\/video\/(\d+)/) || finalUrl.match(/modal_id=(\d+)/);
      if (!idMatch) return null;
      awemeId = idMatch[1];
    }

    // Fast path: check pre-populated Douyin media cache from profile/mix extraction
    const cached = getCachedDouyinMedia(awemeId);
    if (cached) {
      const built = await buildResolvedFromCachedDouyin(url, cached, itemId);
      if (built) return built;
    }

    const shareUrl = `https://www.iesdouyin.com/share/video/${awemeId}/`;
    let html = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { response } = await safeFetch(shareUrl, {
        headers: {
          'User-Agent': MOBILE_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        timeoutMs: 15000,
      });
      if (response.ok) {
        const body = await response.text();
        if (body.includes('window._ROUTER_DATA')) {
          html = body;
          break;
        }
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 650));
      }
    }
    if (!html) return null;

    const routerMatch = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})<\/script>/);
    if (!routerMatch) return null;

    const routerJson = JSON.parse(routerMatch[1]) as {
      loaderData?: Record<string, { videoInfoRes?: { item_list?: Array<{
        desc?: string;
        author?: { nickname?: string };
        video?: {
          duration?: number;
          cover?: { url_list?: string[] };
          play_addr?: { url_list?: string[] };
        };
      }> } }>;
    };

    const loaderValues = Object.values(routerJson.loaderData ?? {});
    const item = loaderValues.find((v) => v?.videoInfoRes?.item_list?.length)?.videoInfoRes?.item_list?.[0];
    const rawPlay = item?.video?.play_addr?.url_list?.[0];
    if (!rawPlay) return null;

    const noWatermarkPlay = rawPlay.replace('/playwm/', '/play/');
    await assertPublicUrl(noWatermarkPlay);
    const title = item?.desc?.trim() || `Douyin_${awemeId}`;
    const thumbUrl = item?.video?.cover?.url_list?.[0];
    const branded = buildBrandedFilename('douyin', title, 'mp4', 'HD');

    const ticketId = createTicket({
      mediaUrl: noWatermarkPlay,
      thumbUrl,
      headers: {
        'User-Agent': MOBILE_UA,
        Referer: 'https://www.douyin.com/',
      },
      filename: branded,
      mimeType: 'video/mp4',
      platform: 'douyin',
    });

    return {
      id: itemId,
      sourceUrl: url,
      platform: 'douyin',
      title,
      author: item?.author?.nickname,
      durationSec: item?.video?.duration ? Math.round(item.video.duration / 1000) : undefined,
      thumbnailUrl: thumbUrl ? `/api/thumb?id=${ticketId}` : undefined,
      brandedFilename: branded,
      formats: [
        {
          quality: 'HD',
          label: 'MP4 · គ្មាន Watermark',
          ext: 'mp4',
          filename: branded,
          ticketId,
        },
      ],
      status: 'ready',
    };
  } catch {
    return null;
  }
}

async function resolveFacebook(url: string, itemId: string): Promise<ResolvedVideo> {
  let finalUrl = url;
  try {
    const first = await safeFetch(url, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      },
      timeoutMs: 16000,
    });
    finalUrl = first.finalUrl;
    const html = await first.response.text();

    const parsed = parseFacebookHtml(html);
    if (parsed.hdUrl || parsed.sdUrl) {
      return await buildFacebookResponse(url, itemId, parsed);
    }
  } catch {
    // Try plugin embed or fallback below
  }

  // Strategy 2: Facebook Video Plugin embed HTML
  try {
    const embedUrl = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(finalUrl)}&show_text=0`;
    const { response } = await safeFetch(embedUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeoutMs: 15000,
    });
    if (response.ok) {
      const html = await response.text();
      const parsed = parseFacebookHtml(html);
      if (parsed.hdUrl || parsed.sdUrl) {
        return await buildFacebookResponse(url, itemId, parsed);
      }
    }
  } catch {
    // Continue to server-side fallback
  }

  // Strategy 3: Server-side extraction relay (hidden from user)
  try {
    const body = new URLSearchParams({ URLz: finalUrl }).toString();
    const { response } = await safeFetch('https://fdown.net/download.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': DESKTOP_UA,
        Origin: 'https://fdown.net',
        Referer: 'https://fdown.net/',
      },
      body,
      timeoutMs: 18000,
    });
    if (response.ok) {
      const html = await response.text();
      const $ = cheerio.load(html);
      const hdUrl = $('#hdlink').attr('href');
      const sdUrl = $('#sdlink').attr('href');
      const thumbUrl = $('.lib-img-show').attr('src');
      const titleText = $('.lib-row .lib-header').text().trim();

      if (hdUrl || sdUrl) {
        return await buildFacebookResponse(url, itemId, {
          hdUrl,
          sdUrl,
          thumbUrl,
          title: titleText || undefined,
        });
      }
    }
  } catch {
    // Fall through to error
  }

  throw new Error('មិនអាចទាញយកវីដេអូ Facebook នេះបានទេ (សូមប្រាកដថាវីដេអូជាសាធារណៈ Public)');
}

function parseFacebookHtml(html: string): {
  hdUrl?: string;
  sdUrl?: string;
  title?: string;
  thumbUrl?: string;
} {
  const extractPattern = (patterns: RegExp[]): string | undefined => {
    for (const re of patterns) {
      const m = html.match(re);
      if (m && m[1]) {
        const cleaned = decodeHtmlAndJsonUrl(m[1]);
        if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) {
          return cleaned;
        }
      }
    }
    return undefined;
  };

  const hdUrl = extractPattern([
    /"browser_native_hd_url":"([^"]+)"/,
    /"playable_url_quality_hd":"([^"]+)"/,
    /"hd_src_no_ratelimit":"([^"]+)"/,
    /"hd_src":"([^"]+)"/,
  ]);

  const sdUrl = extractPattern([
    /"browser_native_sd_url":"([^"]+)"/,
    /"playable_url":"([^"]+)"/,
    /"sd_src_no_ratelimit":"([^"]+)"/,
    /"sd_src":"([^"]+)"/,
  ]);

  const $ = cheerio.load(html);
  const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || $('title').text().trim();
  const ogImage = $('meta[property="og:image"]').attr('content')?.trim();
  const ogVideo = $('meta[property="og:video"]').attr('content')?.trim() || $('meta[property="og:video:url"]').attr('content')?.trim();

  return {
    hdUrl: hdUrl || (ogVideo && ogVideo.startsWith('http') ? ogVideo : undefined),
    sdUrl,
    title: ogTitle && ogTitle !== 'Facebook' ? ogTitle : undefined,
    thumbUrl: ogImage && ogImage.startsWith('http') ? ogImage : undefined,
  };
}

async function buildFacebookResponse(
  sourceUrl: string,
  itemId: string,
  parsed: { hdUrl?: string; sdUrl?: string; title?: string; thumbUrl?: string }
): Promise<ResolvedVideo> {
  const title = parsed.title?.trim() || 'Facebook_Video';
  const formats: VideoFormatOption[] = [];

  if (parsed.hdUrl) {
    try {
      await assertPublicUrl(parsed.hdUrl);
      const branded = buildBrandedFilename('facebook', title, 'mp4', 'HD');
      const ticketId = createTicket({
        mediaUrl: parsed.hdUrl,
        thumbUrl: parsed.thumbUrl,
        headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.facebook.com/' },
        filename: branded,
        mimeType: 'video/mp4',
        platform: 'facebook',
      });
      formats.push({
        quality: 'HD',
        label: 'MP4 · HD 720p/1080p',
        ext: 'mp4',
        filename: branded,
        ticketId,
      });
    } catch {
      // Skip invalid URL
    }
  }

  if (parsed.sdUrl && parsed.sdUrl !== parsed.hdUrl) {
    try {
      await assertPublicUrl(parsed.sdUrl);
      const branded = buildBrandedFilename('facebook', title, 'mp4', 'SD');
      const ticketId = createTicket({
        mediaUrl: parsed.sdUrl,
        thumbUrl: parsed.thumbUrl,
        headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.facebook.com/' },
        filename: branded,
        mimeType: 'video/mp4',
        platform: 'facebook',
      });
      formats.push({
        quality: 'SD',
        label: 'MP4 · SD 480p',
        ext: 'mp4',
        filename: branded,
        ticketId,
      });
    } catch {
      // Skip invalid URL
    }
  }

  if (formats.length === 0) {
    throw new Error('រកមិនឃើញតំណវីដេអូ Facebook ដែលអាចទាញយកបានទេ');
  }

  return {
    id: itemId,
    sourceUrl,
    platform: 'facebook',
    title,
    thumbnailUrl: parsed.thumbUrl ? `/api/thumb?id=${formats[0].ticketId}` : undefined,
    brandedFilename: buildBrandedFilename('facebook', title, 'mp4', formats[0].quality),
    formats,
    status: 'ready',
  };
}

export async function resolveSingleVideo(
  rawUrl: string,
  renameOptions?: RenameOptions
): Promise<ResolvedVideo> {
  const itemId = crypto.randomUUID();
  const check = detectAndValidateUserUrl(rawUrl);

  if (!check.valid || !check.url || !check.platform) {
    return {
      id: itemId,
      sourceUrl: rawUrl,
      platform: 'youtube',
      title: rawUrl,
      brandedFilename: '',
      formats: [],
      status: 'error',
      error: check.error || 'តំណភ្ជាប់មិនត្រឹមត្រូវ',
    };
  }

  const { url, platform } = check;

  try {
    let result: ResolvedVideo;
    if (platform === 'youtube') {
      result = await resolveYoutube(url, itemId);
    } else if (platform === 'tiktok') {
      const viaApi = await resolveTikWm(url, 'tiktok', itemId);
      if (viaApi) {
        result = viaApi;
      } else {
        const viaDirect = await resolveTiktokDirect(url, itemId);
        if (!viaDirect) throw new Error('មិនអាចទាញយកវីដេអូ TikTok នេះបានទេ');
        result = viaDirect;
      }
    } else if (platform === 'douyin') {
      const viaDirect = await resolveDouyinDirect(url, itemId);
      if (viaDirect) {
        result = viaDirect;
      } else {
        const viaApi = await resolveTikWm(url, 'douyin', itemId);
        if (!viaApi) throw new Error('មិនអាចទាញយកវីដេអូ Douyin នេះបានទេ');
        result = viaApi;
      }
    } else {
      result = await resolveFacebook(url, itemId);
    }

    if (result.status === 'ready') {
      for (const fmt of result.formats) {
        const updatedName = buildBrandedFilename(
          result.platform,
          result.title,
          fmt.ext,
          fmt.quality,
          renameOptions
        );
        fmt.filename = updatedName;
        const ticket = ticketStore.get(fmt.ticketId);
        if (ticket) {
          ticket.filename = updatedName;
          if (fmt.ticketId.startsWith('vs1.')) {
            const refreshed = encodeStatelessTicket(ticket, ticket.createdAt);
            if (refreshed) {
              fmt.ticketId = refreshed;
              ticketStore.set(refreshed, { ...ticket, id: refreshed });
            }
          }
        }
      }
      if (result.formats[0]) {
        result.brandedFilename = result.formats[0].filename;
        if (result.thumbnailUrl?.startsWith('/api/thumb?id=')) {
          result.thumbnailUrl = `/api/thumb?id=${result.formats[0].ticketId}`;
        }
      }
    }

    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'មានបញ្ហាក្នុងការវិភាគតំណភ្ជាប់';
    return {
      id: itemId,
      sourceUrl: rawUrl,
      platform,
      title: rawUrl,
      brandedFilename: '',
      formats: [],
      status: 'error',
      error: message,
    };
  }
}
