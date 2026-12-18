import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type { EpisodeLinkItem, ExtractEpisodesResponse, Platform, ResolvedVideo } from '../src/types.ts';
import { launchHeadlessChromium } from './chromiumLaunch.ts';
import {
  buildResolvedFromCachedDouyin,
  seedDouyinMediaCache,
  type CachedDouyinMedia,
} from './extractors.ts';
import { assertPublicUrl, safeFetch } from './security.ts';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface RawEpisodeCandidate {
  url: string;
  title: string;
  durationSec?: number;
  thumbnailUrl?: string;
  explicitIndex?: number;
}

const KHMER_DIGITS = ['០', '១', '២', '៣', '៤', '៥', '៦', '៧', '៨', '៩'];

export function normalizeNumerals(input: string): string {
  let out = input;
  for (let i = 0; i < 10; i += 1) {
    out = out.replaceAll(KHMER_DIGITS[i], String(i));
  }
  out = out.replace(/[\uFF10-\uFF19]/g, (ch) => String(ch.charCodeAt(0) - 0xff10));
  return out;
}

function isLikelyYearOrResolution(num: number): boolean {
  if (!Number.isFinite(num) || num <= 0) return true;
  if (num >= 1980 && num <= 2099) return true;
  if (num === 360 || num === 480 || num === 720 || num === 1080 || num === 1440 || num === 2160) {
    return true;
  }
  return false;
}

export function extractEpisodeNumber(title: string, url?: string): number | null {
  const normalizedTitle = normalizeNumerals(title || '');
  const cleanedTech = normalizedTitle
    .replace(/\b(?:360|480|720|1080|1440|2160)p\b/gi, ' ')
    .replace(/\b(?:24|30|60|120)\s*fps\b/gi, ' ')
    .replace(/\b(?:4k|8k)\b/gi, ' ');

  const explicitPatterns: RegExp[] = [
    /(?:ភាគទី|ភាគ)\s*[:.#\-_ ]*0*(\d{1,4})(?!\d)/i,
    /第\s*0*(\d{1,4})\s*[集话回期篇部]/i,
    /(?:^|[^\d])0*(\d{1,4})\s*[上中下补集话回](?:$|[^\d])/i,
    /(?:episode|episod|ep|part|pt|chapter|chap|ch)\s*[:.#\-_ ]*0*(\d{1,4})(?!\d)/i,
    /(?:^|[\s\-_|(\[【])e\s*[:.#\-_]?0*(\d{1,4})(?=$|[\s\-_|)\]】.,!])/i,
    /#\s*0*(\d{1,4})(?!\d)/,
  ];

  for (const pattern of explicitPatterns) {
    const m = cleanedTech.match(pattern);
    if (m && m[1]) {
      const val = Number.parseInt(m[1], 10);
      if (Number.isFinite(val) && val > 0 && val <= 9999) {
        return val;
      }
    }
  }

  const withoutSeason = cleanedTech
    .replace(/\bseason\s*[:.#\-_ ]*0*\d{1,3}\b/gi, ' ')
    .replace(/\bs0*\d{1,2}\b(?=\s*[-–|:,])/gi, ' ')
    .replace(/第\s*0*\d{1,3}\s*季/gi, ' ')
    .replace(/រដូវកាល(?:ទី)?\s*0*\d{1,3}/gi, ' ');

  const bracketMatches = [...withoutSeason.matchAll(/(?:\[|\(|【|《)\s*0*(\d{1,4})\s*(?:\]|】|\)|》)/g)];
  for (const m of bracketMatches) {
    const val = Number.parseInt(m[1], 10);
    if (!isLikelyYearOrResolution(val)) {
      return val;
    }
  }

  const edgeMatches = [
    ...withoutSeason.matchAll(/(?:^|[\s\-_|·/])0*(\d{1,4})(?=$|[\s\-_|·/])/g),
  ];
  for (const m of edgeMatches) {
    const val = Number.parseInt(m[1], 10);
    if (!isLikelyYearOrResolution(val)) {
      return val;
    }
  }

  if (url) {
    const urlMatch = url.match(/[?&](?:episode|ep|part|index)=0*(\d{1,4})\b/i);
    if (urlMatch && urlMatch[1]) {
      const val = Number.parseInt(urlMatch[1], 10);
      if (Number.isFinite(val) && val > 0 && val <= 9999) {
        return val;
      }
    }
  }

  return null;
}

function deriveSeriesKeyword(
  seedTitle: string | undefined,
  episodes: EpisodeLinkItem[]
): string | undefined {
  if (!seedTitle || episodes.length < 3) return undefined;
  const trimmed = seedTitle.trim();
  if (!trimmed) return undefined;

  const candidates: string[] = [];
  const bracketMatch = trimmed.match(/(?:【([^】]{2,36})】|\[([^\]]{2,36})\]|《([^》]{2,36})》)/);
  const bracketInner = (bracketMatch?.[1] || bracketMatch?.[2] || bracketMatch?.[3] || '').trim();
  if (bracketInner.length >= 2) {
    candidates.push(bracketInner);
  }

  const cleanedPrefix = trimmed
    .replace(/(?:ភាគទី|ភាគ|episode|episod|ep|part|pt|season|第\s*\d+\s*[集话回季])[\s\S]*$/i, '')
    .replace(/^[\s【\[《("']+/, '')
    .replace(/[\s\-_:|·,】\]》)"']+$/, '')
    .trim();
  if (cleanedPrefix.length >= 3) {
    candidates.push(cleanedPrefix);
    const words = cleanedPrefix.split(/\s+/).filter((w) => w.length >= 2);
    if (words.length >= 2) {
      candidates.push(words.slice(0, 3).join(' '));
      candidates.push(words.slice(0, 2).join(' '));
    }
  }

  for (const kw of candidates) {
    if (kw.length < 2) continue;
    const lowerKw = kw.toLowerCase();
    const matchCount = episodes.filter((ep) => ep.title.toLowerCase().includes(lowerKw)).length;
    if (matchCount >= 2 && matchCount < episodes.length) {
      return kw;
    }
  }

  return undefined;
}

export function extractSeasonNumber(title: string): { seasonNumber: number; seasonTitle: string } {
  const norm = normalizeNumerals(title || '');
  const m =
    norm.match(/(?:season|រដូវកាល(?:ទី)?)\s*[:.#\-_ ]*0*(\d{1,2})\b/i) ||
    norm.match(/\bs0*(\d{1,2})(?=e\d|\b)/i) ||
    norm.match(/第\s*0*(\d{1,2})\s*[季部]/i);
  if (m && m[1]) {
    const sNum = Number.parseInt(m[1], 10);
    if (Number.isFinite(sNum) && sNum > 0 && sNum <= 20) {
      return { seasonNumber: sNum, seasonTitle: `រដូវកាលទី ${sNum} (Season ${sNum})` };
    }
  }
  if (/第二季|第二部/i.test(norm)) return { seasonNumber: 2, seasonTitle: 'រដូវកាលទី 2 (Season 2)' };
  if (/第三季|第三部/i.test(norm)) return { seasonNumber: 3, seasonTitle: 'រដូវកាលទី 3 (Season 3)' };
  if (/第四季|第四部/i.test(norm)) return { seasonNumber: 4, seasonTitle: 'រដូវកាលទី 4 (Season 4)' };
  return { seasonNumber: 1, seasonTitle: 'រដូវកាលទី 1 (Season 1)' };
}

function sortAndNumberEpisodes(
  candidates: RawEpisodeCandidate[],
  platform: Platform,
  defaultNewestFirst: boolean
): { episodes: EpisodeLinkItem[]; detectedNumberedCount: number } {
  const deduped: RawEpisodeCandidate[] = [];
  const seenUrls = new Set<string>();
  for (const item of candidates) {
    const cleanUrl = item.url.trim();
    if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);
    deduped.push({
      ...item,
      url: cleanUrl,
      title: item.title.trim() || `${platform.toUpperCase()} Video`,
    });
  }

  if (deduped.length === 0) {
    return { episodes: [], detectedNumberedCount: 0 };
  }

  const annotated = deduped.map((item, idx) => {
    const season = extractSeasonNumber(item.title);
    return {
      ...item,
      originalIndex: idx,
      parsedEpisodeNumber: item.explicitIndex ?? extractEpisodeNumber(item.title, item.url),
      seasonNumber: season.seasonNumber,
      seasonTitle: season.seasonTitle,
    };
  });

  const numberedCount = annotated.filter((x) => x.parsedEpisodeNumber !== null).length;

  const ordered = [...annotated];
  if (numberedCount >= 2 || (deduped.length === 1 && numberedCount === 1)) {
    ordered.sort((a, b) => {
      if (a.seasonNumber !== b.seasonNumber) {
        return a.seasonNumber - b.seasonNumber;
      }
      if (a.parsedEpisodeNumber !== null && b.parsedEpisodeNumber !== null) {
        if (a.parsedEpisodeNumber !== b.parsedEpisodeNumber) {
          return a.parsedEpisodeNumber - b.parsedEpisodeNumber;
        }
        return a.originalIndex - b.originalIndex;
      }
      if (a.parsedEpisodeNumber !== null) return -1;
      if (b.parsedEpisodeNumber !== null) return 1;
      return a.originalIndex - b.originalIndex;
    });
  } else if (defaultNewestFirst) {
    ordered.reverse();
  }

  const maxDisplayNum = ordered.reduce((acc, item, idx) => {
    const candidateNum = item.parsedEpisodeNumber ?? idx + 1;
    return Math.max(acc, candidateNum);
  }, ordered.length);
  const padWidth = maxDisplayNum >= 1000 ? 4 : maxDisplayNum >= 100 ? 3 : 2;

  const episodes: EpisodeLinkItem[] = ordered.map((item, idx) => {
    const seq = idx + 1;
    const displayNum = item.parsedEpisodeNumber ?? seq;
    return {
      id: crypto.randomUUID(),
      sequenceNumber: seq,
      formattedNumber: String(displayNum).padStart(padWidth, '0'),
      parsedEpisodeNumber: item.parsedEpisodeNumber,
      seasonNumber: item.seasonNumber,
      seasonTitle: item.seasonTitle,
      title: item.title,
      url: item.url,
      platform,
      durationSec: item.durationSec,
      thumbnailUrl: item.thumbnailUrl,
    };
  });

  return { episodes, detectedNumberedCount: numberedCount };
}

function parseDurationText(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parts = raw
    .trim()
    .split(':')
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

function extractBalancedJsonObject(text: string, marker: string): string | null {
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const braceStart = text.indexOf('{', idx + marker.length);
  if (braceStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = braceStart; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(braceStart, i + 1);
      }
    }
  }
  return null;
}

function readYoutubeText(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as { simpleText?: string; runs?: Array<{ text?: string }>; content?: string };
  if (typeof rec.simpleText === 'string') return rec.simpleText;
  if (typeof rec.content === 'string') return rec.content;
  if (Array.isArray(rec.runs)) {
    return rec.runs.map((r) => r.text || '').join('');
  }
  return '';
}

function collectYoutubeVideosFromJson(
  node: unknown,
  out: RawEpisodeCandidate[],
  continuations: string[],
  seenIds: Set<string>,
  options: { playlistPanelOnly?: boolean } = {}
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectYoutubeVideosFromJson(item, out, continuations, seenIds, options);
    }
    return;
  }

  const rec = node as Record<string, unknown>;
  const keys = options.playlistPanelOnly
    ? ['playlistPanelVideoRenderer', 'playlistVideoRenderer']
    : ['playlistVideoRenderer', 'playlistPanelVideoRenderer', 'gridVideoRenderer', 'videoRenderer'];

  for (const key of keys) {
    const renderer = rec[key] as
      | {
          videoId?: string;
          title?: unknown;
          lengthSeconds?: string;
          lengthText?: unknown;
          thumbnail?: { thumbnails?: Array<{ url?: string }> };
        }
      | undefined;
    if (renderer && typeof renderer.videoId === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(renderer.videoId)) {
      if (!seenIds.has(renderer.videoId)) {
        seenIds.add(renderer.videoId);
        const title = readYoutubeText(renderer.title) || `YouTube_${renderer.videoId}`;
        const durationSec = renderer.lengthSeconds
          ? Number.parseInt(renderer.lengthSeconds, 10)
          : parseDurationText(readYoutubeText(renderer.lengthText));
        const thumbs = renderer.thumbnail?.thumbnails;
        const thumbnailUrl =
          (Array.isArray(thumbs) && thumbs[thumbs.length - 1]?.url) ||
          `https://i.ytimg.com/vi/${renderer.videoId}/hqdefault.jpg`;
        out.push({
          url: `https://www.youtube.com/watch?v=${renderer.videoId}`,
          title,
          durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
          thumbnailUrl,
        });
      }
      return;
    }
  }

  if (!options.playlistPanelOnly && rec.lockupViewModel && typeof rec.lockupViewModel === 'object') {
    const lockup = rec.lockupViewModel as {
      contentId?: string;
      contentType?: string;
      metadata?: { lockupMetadataViewModel?: { title?: { content?: string } } };
    };
    if (
      lockup.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' &&
      typeof lockup.contentId === 'string' &&
      /^[a-zA-Z0-9_-]{11}$/.test(lockup.contentId) &&
      !seenIds.has(lockup.contentId)
    ) {
      seenIds.add(lockup.contentId);
      const title = lockup.metadata?.lockupMetadataViewModel?.title?.content || `YouTube_${lockup.contentId}`;
      out.push({
        url: `https://www.youtube.com/watch?v=${lockup.contentId}`,
        title,
        thumbnailUrl: `https://i.ytimg.com/vi/${lockup.contentId}/hqdefault.jpg`,
      });
    }
  }

  const contCmd = rec.continuationCommand as { token?: string } | undefined;
  if (contCmd && typeof contCmd.token === 'string' && contCmd.token.length > 0) {
    if (!continuations.includes(contCmd.token)) {
      continuations.push(contCmd.token);
    }
  }

  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') {
      collectYoutubeVideosFromJson(val, out, continuations, seenIds, options);
    }
  }
}

async function fetchYoutubeBrowse(payload: Record<string, unknown>): Promise<unknown | null> {
  const { response } = await safeFetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': DESKTOP_UA,
      Origin: 'https://www.youtube.com',
      Referer: 'https://www.youtube.com/',
      'Accept-Language': 'en-US,en;q=0.9,km;q=0.8',
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: '2.20241126.01.00',
          hl: 'en',
          gl: 'US',
        },
      },
      ...payload,
    }),
    timeoutMs: 16000,
  });

  if (!response.ok) return null;
  return response.json();
}

async function fetchYoutubePlaylistById(
  listId: string,
  candidates: RawEpisodeCandidate[],
  seenIds: Set<string>
): Promise<string> {
  let seriesTitle = '';
  const continuations: string[] = [];

  try {
    const playlistUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
    const { response } = await safeFetch(playlistUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept-Language': 'en-US,en;q=0.9,km;q=0.8',
      },
      timeoutMs: 16000,
    });
    if (response.ok) {
      const html = await response.text();
      const jsonStr =
        extractBalancedJsonObject(html, 'var ytInitialData =') ||
        extractBalancedJsonObject(html, 'window["ytInitialData"] =');
      if (jsonStr) {
        const data = JSON.parse(jsonStr) as {
          metadata?: { playlistMetadataRenderer?: { title?: string } };
          header?: { playlistHeaderRenderer?: { title?: unknown } };
        };
        seriesTitle =
          data.metadata?.playlistMetadataRenderer?.title ||
          readYoutubeText(data.header?.playlistHeaderRenderer?.title) ||
          '';
        collectYoutubeVideosFromJson(data, candidates, continuations, seenIds);
      }
    }
  } catch {
    // Fall through to browse API
  }

  if (candidates.length === 0) {
    const browseJson = await fetchYoutubeBrowse({ browseId: `VL${listId}` });
    if (browseJson) {
      const metaTitle = (browseJson as { metadata?: { playlistMetadataRenderer?: { title?: string } } })
        ?.metadata?.playlistMetadataRenderer?.title;
      if (metaTitle) seriesTitle = metaTitle;
      collectYoutubeVideosFromJson(browseJson, candidates, continuations, seenIds);
    }
  }

  let page = 0;
  while (continuations.length > 0 && page < 15 && candidates.length < 1500) {
    const token = continuations.shift();
    if (!token) break;
    page += 1;
    try {
      const nextJson = await fetchYoutubeBrowse({ continuation: token });
      if (!nextJson) break;
      collectYoutubeVideosFromJson(nextJson, candidates, continuations, seenIds);
    } catch {
      break;
    }
  }

  return seriesTitle;
}

async function extractYoutubeEpisodes(url: string): Promise<ExtractEpisodesResponse> {
  const parsed = new URL(url);
  const listId = parsed.searchParams.get('list')?.trim() || null;
  const candidates: RawEpisodeCandidate[] = [];
  const continuations: string[] = [];
  const seenIds = new Set<string>();
  let seriesTitle = '';
  let defaultNewestFirst = false;
  let sourceKind: 'playlist' | 'profile' | 'episode' = 'playlist';
  let seedTitle: string | undefined;

  if (listId && /^[a-zA-Z0-9_-]{8,}$/.test(listId)) {
    sourceKind = 'playlist';
    seriesTitle = await fetchYoutubePlaylistById(listId, candidates, seenIds);
  } else {
    const isChannelPath = /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)(?:\/(?:videos|shorts|streams|featured|playlists))?\/?$/i.test(
      parsed.pathname
    );
    let fetchTarget = url;

    if (isChannelPath) {
      sourceKind = 'profile';
      defaultNewestFirst = true;
      const basePath = parsed.pathname.replace(/\/(videos|shorts|streams|featured|playlists)\/?$/i, '').replace(/\/$/, '');
      if (!/\/(shorts|streams)\/?$/i.test(parsed.pathname)) {
        fetchTarget = `${parsed.origin}${basePath}/videos`;
      }
    } else {
      sourceKind = 'episode';
    }

    const { response } = await safeFetch(fetchTarget, {
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept-Language': 'en-US,en;q=0.9,km;q=0.8',
      },
      timeoutMs: 16000,
    });

    let channelId: string | null = null;
    const html = response.ok ? await response.text() : '';

    if (html) {
      const $ = cheerio.load(html);
      const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || '';
      const chMatch =
        html.match(/"channelId":"(UC[a-zA-Z0-9_-]{20,})"/) ||
        html.match(/<meta\s+itemprop="channelId"\s+content="(UC[a-zA-Z0-9_-]{20,})"/i);
      channelId = chMatch?.[1] || null;

      const jsonStr =
        extractBalancedJsonObject(html, 'var ytInitialData =') ||
        extractBalancedJsonObject(html, 'window["ytInitialData"] =');

      if (sourceKind === 'profile') {
        if (jsonStr) {
          const data = JSON.parse(jsonStr) as {
            metadata?: { channelMetadataRenderer?: { title?: string } };
          };
          seriesTitle = data.metadata?.channelMetadataRenderer?.title || ogTitle;
          collectYoutubeVideosFromJson(data, candidates, continuations, seenIds);
        }
        let page = 0;
        while (continuations.length > 0 && page < 30 && candidates.length < 2000) {
          const token = continuations.shift();
          if (!token) break;
          page += 1;
          try {
            const nextJson = await fetchYoutubeBrowse({ continuation: token });
            if (!nextJson) break;
            collectYoutubeVideosFromJson(nextJson, candidates, continuations, seenIds);
          } catch {
            break;
          }
        }
        if (candidates.length === 0 && channelId && channelId.startsWith('UC')) {
          const uploadsId = `UU${channelId.slice(2)}`;
          const plTitle = await fetchYoutubePlaylistById(uploadsId, candidates, seenIds);
          if (!seriesTitle && plTitle) seriesTitle = plTitle;
        }
      } else {
        seedTitle = ogTitle || undefined;
        if (jsonStr) {
          const data = JSON.parse(jsonStr);
          collectYoutubeVideosFromJson(data, candidates, continuations, seenIds, {
            playlistPanelOnly: true,
          });
        }
        if (candidates.length === 0 && channelId && channelId.startsWith('UC')) {
          const uploadsId = `UU${channelId.slice(2)}`;
          defaultNewestFirst = true;
          const plTitle = await fetchYoutubePlaylistById(uploadsId, candidates, seenIds);
          seriesTitle = plTitle || 'បញ្ជីវីដេអូពី Channel';
        }
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      'រកមិនឃើញបញ្ជីភាគ YouTube ទេ — សូមបិទភ្ជាប់តំណ Playlist, Channel ឬតំណភាគទី ១។'
    );
  }

  const { episodes, detectedNumberedCount } = sortAndNumberEpisodes(
    candidates,
    'youtube',
    defaultNewestFirst
  );

  const detectedSeriesKeyword =
    sourceKind === 'episode' ? deriveSeriesKeyword(seedTitle, episodes) : undefined;

  return {
    seriesTitle: seriesTitle || 'បញ្ជីរឿង YouTube',
    platform: 'youtube',
    sourceUrl: url,
    totalCount: episodes.length,
    detectedNumberedCount,
    sourceKind,
    detectedSeriesKeyword,
    episodes,
  };
}

interface TikWmListVideo {
  video_id?: string;
  id?: string;
  aweme_id?: string;
  title?: string;
  duration?: number;
  cover?: string;
  origin_cover?: string;
  author?: { unique_id?: string; nickname?: string; id?: string };
}

function normalizeTikWmThumb(raw?: string): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  if (raw.startsWith('/')) return `https://www.tikwm.com${raw}`;
  return undefined;
}

async function fetchTikWmSingleVideoInfo(videoUrl: string): Promise<{
  title?: string;
  authorUniqueId?: string;
  authorNickname?: string;
  authorId?: string;
} | null> {
  try {
    const body = new URLSearchParams({ url: videoUrl, hd: '1' }).toString();
    const { response } = await safeFetch('https://www.tikwm.com/api/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
      },
      body,
      timeoutMs: 14000,
    });
    if (!response.ok) return null;
    const json = (await response.json()) as {
      code?: number;
      data?: {
        title?: string;
        author?: { id?: string; unique_id?: string; nickname?: string };
      };
    };
    if (json.code !== 0 || !json.data) return null;
    return {
      title: json.data.title?.trim(),
      authorUniqueId: json.data.author?.unique_id,
      authorNickname: json.data.author?.nickname,
      authorId: json.data.author?.id,
    };
  } catch {
    return null;
  }
}

async function fetchTikWmUserPosts(uniqueId: string): Promise<{
  candidates: RawEpisodeCandidate[];
  seriesTitle: string;
}> {
  const candidates: RawEpisodeCandidate[] = [];
  let seriesTitle = `@${uniqueId}`;
  let cursor = '0';
  let page = 0;

  while (page < 40 && candidates.length < 1500) {
    page += 1;
    const body = new URLSearchParams({
      unique_id: uniqueId,
      count: '33',
      cursor,
    }).toString();

    const { response } = await safeFetch('https://www.tikwm.com/api/user/posts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
      },
      body,
      timeoutMs: 16000,
    });

    if (!response.ok) break;
    const json = (await response.json()) as {
      code?: number;
      data?: {
        videos?: TikWmListVideo[];
        cursor?: string | number;
        hasMore?: boolean;
      };
    };

    if (json.code !== 0 || !json.data || !Array.isArray(json.data.videos)) break;
    const videos = json.data.videos;
    if (videos.length === 0) break;

    for (const v of videos) {
      const vid = v.video_id || v.id || v.aweme_id;
      if (!vid) continue;
      const authorHandle = v.author?.unique_id || uniqueId;
      if (v.author?.nickname && seriesTitle === `@${uniqueId}`) {
        seriesTitle = v.author.nickname;
      }
      candidates.push({
        url: `https://www.tiktok.com/@${authorHandle}/video/${vid}`,
        title: v.title?.trim() || `TikTok_${vid}`,
        durationSec: v.duration,
        thumbnailUrl: normalizeTikWmThumb(v.cover || v.origin_cover),
      });
    }

    if (!json.data.hasMore || !json.data.cursor) break;
    const nextCursor = String(json.data.cursor);
    if (nextCursor === cursor) break;
    cursor = nextCursor;
  }

  return { candidates, seriesTitle };
}

async function fetchTikWmPlaylist(mixId: string, fallbackAuthor?: string): Promise<{
  candidates: RawEpisodeCandidate[];
  seriesTitle: string;
}> {
  const candidates: RawEpisodeCandidate[] = [];
  let seriesTitle = '';
  let cursor = '0';
  let page = 0;

  while (page < 10 && candidates.length < 300) {
    page += 1;
    const body = new URLSearchParams({
      mix_id: mixId,
      playlist_id: mixId,
      count: '30',
      cursor,
    }).toString();

    const { response } = await safeFetch('https://www.tikwm.com/api/playlist/video', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
      },
      body,
      timeoutMs: 16000,
    });

    if (!response.ok) break;
    const json = (await response.json()) as {
      code?: number;
      data?: {
        mix_info?: { mix_name?: string; name?: string };
        videos?: TikWmListVideo[];
        itemList?: TikWmListVideo[];
        cursor?: string | number;
        hasMore?: boolean;
      };
    };

    if (json.code !== 0 || !json.data) break;
    if (!seriesTitle) {
      seriesTitle = json.data.mix_info?.mix_name || json.data.mix_info?.name || '';
    }
    const list = json.data.videos || json.data.itemList || [];
    if (!Array.isArray(list) || list.length === 0) break;

    for (const v of list) {
      const vid = v.video_id || v.id || v.aweme_id;
      if (!vid) continue;
      const authorHandle = v.author?.unique_id || fallbackAuthor || 'tiktok';
      candidates.push({
        url: `https://www.tiktok.com/@${authorHandle}/video/${vid}`,
        title: v.title?.trim() || `TikTok_${vid}`,
        durationSec: v.duration,
        thumbnailUrl: normalizeTikWmThumb(v.cover || v.origin_cover),
      });
    }

    if (!json.data.hasMore || !json.data.cursor) break;
    const nextCursor = String(json.data.cursor);
    if (nextCursor === cursor) break;
    cursor = nextCursor;
  }

  return { candidates, seriesTitle };
}

async function extractTiktokEpisodes(url: string): Promise<ExtractEpisodesResponse> {
  const { finalUrl, response } = await safeFetch(url, {
    headers: {
      'User-Agent': DESKTOP_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    timeoutMs: 16000,
  });

  const html = response.ok ? await response.text() : '';
  const parsedFinal = new URL(finalUrl);
  const pathHandleMatch = parsedFinal.pathname.match(/\/@([a-zA-Z0-9._-]+)/);
  let uniqueId = pathHandleMatch?.[1] || '';

  const playlistIdMatch =
    parsedFinal.pathname.match(/\/playlist\/[^/]*-(\d{10,})/) ||
    parsedFinal.pathname.match(/\/playlist\/(\d{10,})/) ||
    parsedFinal.searchParams.get('mix_id')?.match(/^(\d{10,})$/);
  let mixId = playlistIdMatch?.[1] || '';
  let seriesTitle = '';
  let seedTitle: string | undefined;
  let candidates: RawEpisodeCandidate[] = [];
  let defaultNewestFirst = true;
  let sourceKind: 'playlist' | 'profile' | 'episode' = mixId
    ? 'playlist'
    : parsedFinal.pathname.includes('/video/')
    ? 'episode'
    : 'profile';

  if (html) {
    try {
      const $ = cheerio.load(html);
      const jsonText = $('#__UNIVERSAL_DATA_FOR_REHYDRATION__').text();
      if (jsonText) {
        const parsed = JSON.parse(jsonText) as Record<string, unknown>;
        const scope = (parsed.__DEFAULT_SCOPE__ ?? {}) as Record<string, unknown>;

        const videoDetail = scope['webapp.video-detail'] as
          | {
              itemInfo?: {
                itemStruct?: {
                  desc?: string;
                  author?: { uniqueId?: string; nickname?: string };
                  mixInfo?: { id?: string; name?: string };
                };
              };
            }
          | undefined;
        const itemStruct = videoDetail?.itemInfo?.itemStruct;
        if (itemStruct) {
          seedTitle = itemStruct.desc?.trim() || undefined;
          if (!uniqueId && itemStruct.author?.uniqueId) {
            uniqueId = itemStruct.author.uniqueId;
          }
          if (!mixId && itemStruct.mixInfo?.id) {
            mixId = itemStruct.mixInfo.id;
            seriesTitle = itemStruct.mixInfo.name || '';
          }
        }

        const playlistDetail = scope['webapp.playlist-detail'] as
          | {
              mixInfo?: { name?: string };
              itemList?: Array<{
                id?: string;
                desc?: string;
                author?: { uniqueId?: string };
                video?: { duration?: number; cover?: string };
              }>;
            }
          | undefined;
        if (playlistDetail?.itemList?.length) {
          seriesTitle = seriesTitle || playlistDetail.mixInfo?.name || '';
          defaultNewestFirst = false;
          sourceKind = 'playlist';
          for (const item of playlistDetail.itemList) {
            if (!item.id) continue;
            const handle = item.author?.uniqueId || uniqueId || 'tiktok';
            candidates.push({
              url: `https://www.tiktok.com/@${handle}/video/${item.id}`,
              title: item.desc?.trim() || `TikTok_${item.id}`,
              durationSec: item.video?.duration,
              thumbnailUrl: item.video?.cover,
            });
          }
        }
      }
    } catch {
      // Ignore HTML parse failure
    }
  }

  if (sourceKind === 'episode' && (!uniqueId || !seedTitle)) {
    const info = await fetchTikWmSingleVideoInfo(finalUrl);
    if (info) {
      if (!uniqueId && info.authorUniqueId) uniqueId = info.authorUniqueId;
      if (!seedTitle && info.title) seedTitle = info.title;
      if (!seriesTitle && info.authorNickname) seriesTitle = info.authorNickname;
    }
  }

  if (candidates.length === 0 && mixId) {
    const playlistRes = await fetchTikWmPlaylist(mixId, uniqueId);
    candidates = playlistRes.candidates;
    if (playlistRes.seriesTitle) seriesTitle = playlistRes.seriesTitle;
    defaultNewestFirst = false;
    sourceKind = 'playlist';
  }

  if (candidates.length === 0 && uniqueId) {
    const userRes = await fetchTikWmUserPosts(uniqueId);
    candidates = userRes.candidates;
    if (!seriesTitle && userRes.seriesTitle) seriesTitle = userRes.seriesTitle;
    defaultNewestFirst = true;
  }

  if (candidates.length === 0) {
    throw new Error(
      'រកមិនឃើញបញ្ជីភាគ TikTok ទេ — សូមបិទភ្ជាប់តំណ Playlist, តំណ Profile (@username) ឬតំណភាគទី ១។'
    );
  }

  const { episodes, detectedNumberedCount } = sortAndNumberEpisodes(
    candidates,
    'tiktok',
    defaultNewestFirst
  );

  const detectedSeriesKeyword =
    sourceKind === 'episode' ? deriveSeriesKeyword(seedTitle, episodes) : undefined;

  return {
    seriesTitle: seriesTitle || (uniqueId ? `TikTok @${uniqueId}` : 'បញ្ជីរឿង TikTok'),
    platform: 'tiktok',
    sourceUrl: url,
    totalCount: episodes.length,
    detectedNumberedCount,
    sourceKind,
    detectedSeriesKeyword,
    episodes,
  };
}

async function fetchDouyinUserInfo(secUid: string): Promise<{
  nickname?: string;
  awemeCount?: number;
} | null> {
  try {
    const apiUrl = `https://www.iesdouyin.com/web/api/v2/user/info/?sec_uid=${encodeURIComponent(secUid)}`;
    const { response } = await safeFetch(apiUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.iesdouyin.com/',
      },
      timeoutMs: 12000,
    });
    if (!response.ok) return null;
    const json = (await response.json()) as {
      status_code?: number;
      user_info?: {
        nickname?: string;
        aweme_count?: number;
      };
    };
    if (!json.user_info) return null;
    return {
      nickname: json.user_info.nickname?.trim() || undefined,
      awemeCount:
        typeof json.user_info.aweme_count === 'number' ? json.user_info.aweme_count : undefined,
    };
  } catch {
    return null;
  }
}

async function scrapeDouyinViaPlaywright(
  targetUrl: string,
  secUid?: string,
  isProfile = false
): Promise<{
  candidates: RawEpisodeCandidate[];
  seriesTitle: string;
  mediaByAwemeId: Map<string, Omit<CachedDouyinMedia, 'cachedAt'>>;
}> {
  const candidates: RawEpisodeCandidate[] = [];
  const mediaByAwemeId = new Map<string, Omit<CachedDouyinMedia, 'cachedAt'>>();
  let seriesTitle = '';
  const discoveredMixIds = new Set<string>();

  const navigationUrl = secUid
    ? `https://www.iesdouyin.com/share/user/${encodeURIComponent(secUid)}`
    : targetUrl;

  await assertPublicUrl(navigationUrl);
  const browser = await launchHeadlessChromium();

  try {
    const context = await browser.newContext({
      userAgent: DESKTOP_UA,
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    });
    const page = await context.newPage();
    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'image' || type === 'media' || type === 'font') {
        return route.abort();
      }
      return route.continue();
    });

    const postsMap = new Map<string, any>();
    page.on('response', async (res) => {
      const u = res.url();
      if (
        u.includes('/aweme/v1/web/') ||
        u.includes('/mix/') ||
        u.includes('/collection/') ||
        u.includes('/tab/') ||
        u.includes('/feed/')
      ) {
        const txt = await res.text().catch(() => '');
        if (txt.length > 50) {
          try {
            const j = JSON.parse(txt) as any;
            const lists = [
              j.aweme_list,
              j.item_list,
              j.mix_list,
              j.data?.aweme_list,
              j.data?.item_list,
              j.data?.mix_list,
              j.data?.data?.aweme_list,
              j.data?.data?.item_list,
            ];
            for (const list of lists) {
              if (Array.isArray(list)) {
                for (const item of list) {
                  const id = item.aweme_id || item.id;
                  if (id) postsMap.set(String(id), item);
                  const mId = item.mix_info?.mix_id || item.mix_id;
                  if (mId) discoveredMixIds.add(String(mId));
                }
              }
            }
          } catch {}
        }
      }
    });

    await page.goto(navigationUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});

    // Wait for Douyin bdms security token (xmst) so window.fetch gets signed automatically
    await page
      .waitForFunction(
        () => Boolean(window.localStorage.getItem('xmst')),
        null,
        { timeout: 10000 }
      )
      .catch(() => {});
    await page.waitForTimeout(800);

    // Primary strategy for creator profiles: paginate Douyin web aweme/post inside the initialized browser session
    if (secUid) {
      const apiResult = await page.evaluate(async (uid: string) => {
        const collected: Array<{
          aweme_id: string;
          desc: string;
          author?: string;
          mix_id?: string;
          mix_name?: string;
          current_episode?: number;
          duration?: number;
          cover?: string;
          hdUrl?: string;
          hdSizeBytes?: number;
          sdUrl?: string;
          sdSizeBytes?: number;
          audioUrl?: string;
        }> = [];
        const mixIds: string[] = [];
        let authorNickname = '';
        let cursor: string | number = 0;
        const pageSizes = [100, 35, 18];

        for (let pageIdx = 0; pageIdx < 60; pageIdx += 1) {
          let json: any = null;
          const sizesToTry = pageIdx === 0 ? pageSizes : [100];

          for (const count of sizesToTry) {
            let msToken = '';
            try {
              msToken = window.localStorage.getItem('xmst') || '';
            } catch {
              msToken = '';
            }

            const qs = new URLSearchParams({
              device_platform: 'webapp',
              aid: '6383',
              channel: 'channel_pc_web',
              sec_user_id: uid,
              max_cursor: String(cursor),
              locate_query: 'false',
              show_live_replay_strategy: '1',
              need_time_list: '1',
              time_list_query: '0',
              whale_cut_token: '',
              cut_version: '1',
              count: String(count),
              publish_video_strategy_type: '2',
            });
            if (msToken) qs.set('msToken', msToken);

            const pathWithQuery = `/aweme/v1/web/aweme/post/?${qs.toString()}`;
            let candidate: any = null;
            for (let attempt = 0; attempt < 4; attempt += 1) {
              try {
                const res = await fetch(pathWithQuery, { credentials: 'include' });
                const txt = await res.text();
                if (txt.trim().startsWith('{')) {
                  candidate = JSON.parse(txt);
                  break;
                }
              } catch {
                // Retry after short settle
              }
              await new Promise((resolve) => setTimeout(resolve, 1400));
            }

            if (candidate && candidate.status_code === 0 && Array.isArray(candidate.aweme_list)) {
              json = candidate;
              break;
            }
          }

          if (!json || !Array.isArray(json.aweme_list) || json.aweme_list.length === 0) {
            break;
          }

          for (const item of json.aweme_list) {
            const aid = item?.aweme_id || item?.id;
            if (!aid) continue;
            const nickname =
              typeof item?.author?.nickname === 'string' ? item.author.nickname.trim() : '';
            if (!authorNickname && nickname) {
              authorNickname = nickname;
            }
            const mId = item?.mix_info?.mix_id ? String(item.mix_info.mix_id) : undefined;
            if (mId && !mixIds.includes(mId)) {
              mixIds.push(mId);
            }

            const playList: string[] = Array.isArray(item?.video?.play_addr?.url_list)
              ? item.video.play_addr.url_list
              : [];
            let hdUrl =
              playList.find(
                (u) => typeof u === 'string' && !u.includes('www.douyin.com/aweme/v1/play/')
              ) || playList[0];
            let hdSizeBytes =
              typeof item?.video?.play_addr?.data_size === 'number'
                ? item.video.play_addr.data_size
                : undefined;
            let sdUrl: string | undefined;
            let sdSizeBytes: number | undefined;

            const bitRates: any[] = Array.isArray(item?.video?.bit_rate) ? item.video.bit_rate : [];
            let bestHeight = -1;
            let lowestHeight = 99999;
            for (const b of bitRates) {
              if (b?.is_h265 === 1) continue;
              const uList: string[] = Array.isArray(b?.play_addr?.url_list)
                ? b.play_addr.url_list
                : [];
              const u = uList.find((x) => typeof x === 'string' && !x.includes('hvc1'));
              if (!u || u.includes('www.douyin.com/aweme/v1/play/')) continue;
              const h = typeof b?.play_addr?.height === 'number' ? b.play_addr.height : 0;
              const sz =
                typeof b?.play_addr?.data_size === 'number' ? b.play_addr.data_size : undefined;
              if (h > bestHeight) {
                bestHeight = h;
                hdUrl = u;
                hdSizeBytes = sz;
              }
              if (h > 0 && h < lowestHeight) {
                lowestHeight = h;
                sdUrl = u;
                sdSizeBytes = sz;
              }
            }
            if (sdUrl === hdUrl) {
              sdUrl = undefined;
              sdSizeBytes = undefined;
            }

            const musicList: string[] = Array.isArray(item?.music?.play_url?.url_list)
              ? item.music.play_url.url_list
              : [];

            collected.push({
              aweme_id: String(aid),
              desc: typeof item?.desc === 'string' ? item.desc : '',
              author: nickname || undefined,
              mix_id: mId,
              mix_name:
                typeof item?.mix_info?.mix_name === 'string' ? item.mix_info.mix_name : undefined,
              current_episode:
                typeof item?.mix_info?.statis?.current_episode === 'number'
                  ? item.mix_info.statis.current_episode
                  : undefined,
              duration:
                typeof item?.video?.duration === 'number' ? item.video.duration : undefined,
              cover:
                item?.video?.cover?.url_list?.[0] ||
                item?.video?.origin_cover?.url_list?.[0] ||
                undefined,
              hdUrl,
              hdSizeBytes,
              sdUrl,
              sdSizeBytes,
              audioUrl: musicList[0],
            });
          }

          const hasMore = Boolean(json.has_more);
          const nextCursor = json.max_cursor;
          if (!hasMore || nextCursor === undefined || nextCursor === null) break;
          if (String(nextCursor) === String(cursor) || String(nextCursor) === '0') break;
          cursor = nextCursor;
        }

        return { collected, mixIds, authorNickname };
      }, secUid);

      if (apiResult.authorNickname && !seriesTitle) {
        seriesTitle = apiResult.authorNickname;
      }
      for (const item of apiResult.collected) {
        postsMap.set(item.aweme_id, {
          aweme_id: item.aweme_id,
          desc: item.desc,
          author: item.author ? { nickname: item.author } : undefined,
          mix_info:
            item.mix_id || item.mix_name || item.current_episode !== undefined
              ? {
                  mix_id: item.mix_id,
                  mix_name: item.mix_name,
                  statis:
                    item.current_episode !== undefined
                      ? { current_episode: item.current_episode }
                      : undefined,
                }
              : undefined,
          video: {
            duration: item.duration,
            cover: item.cover ? { url_list: [item.cover] } : undefined,
            play_addr: item.hdUrl
              ? { url_list: [item.hdUrl], data_size: item.hdSizeBytes }
              : undefined,
            _sdUrl: item.sdUrl,
            _sdSizeBytes: item.sdSizeBytes,
          },
          music: item.audioUrl ? { play_url: { url_list: [item.audioUrl] } } : undefined,
        });
      }
      for (const mId of apiResult.mixIds) {
        discoveredMixIds.add(mId);
      }
    }

    // Fallback when direct API pagination yielded nothing (e.g. modal video or SSR page)
    if (postsMap.size === 0) {
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

      // Inspect SSR hydration JSON if embedded in page
      try {
        const renderDataRaw = await page.evaluate(() => {
          const el = document.querySelector('#RENDER_DATA');
          return el?.textContent || '';
        });
        if (renderDataRaw) {
          const decoded = decodeURIComponent(renderDataRaw);
          const parsedRender = JSON.parse(decoded) as Record<string, any>;
          const stack: any[] = [parsedRender];
          while (stack.length > 0) {
            const cur = stack.pop();
            if (!cur || typeof cur !== 'object') continue;
            if (Array.isArray(cur)) {
              for (const item of cur) stack.push(item);
              continue;
            }
            const id = cur.awemeId || cur.aweme_id;
            if (id && (cur.desc !== undefined || cur.video)) {
              postsMap.set(String(id), {
                ...cur,
                aweme_id: String(id),
              });
            }
            const mId = cur.mixInfo?.mixId || cur.mix_info?.mix_id;
            if (mId) discoveredMixIds.add(String(mId));
            for (const val of Object.values(cur)) {
              if (val && typeof val === 'object') stack.push(val);
            }
          }
        }
      } catch {
        // Ignore SSR parse error
      }

      // Iterate through profile tabs (作品, 合集, 短剧) only if API pagination didn't succeed
      const tabKeywords = ['作品', '合集', '短剧', 'Collection'];
      for (const kw of tabKeywords) {
        try {
          const tabEl = page.locator(`text=${kw}`).first();
          if ((await tabEl.count()) > 0) {
            await tabEl.click({ force: true }).catch(() => {});
            await page.waitForTimeout(1800);

            for (let r = 0; r < 6; r++) {
              const prevSize: number = postsMap.size;
              await page.evaluate(() => {
                window.scrollTo(0, document.documentElement.scrollHeight);
                document
                  .querySelectorAll('.parent-route-container, .yP5MkONE, [data-e2e="scroll-container"]')
                  .forEach((el) => {
                    (el as HTMLElement).scrollTop = el.scrollHeight;
                  });
              });
              await page.waitForTimeout(1200);
              if (postsMap.size === prevSize && r > 2) {
                break;
              }
            }
          }
        } catch {}
      }

      const domMixIds = await page.evaluate(() => {
        const anchors = Array.from(
          document.querySelectorAll('a[href*="/collection/"], a[href*="/mix/detail/"]')
        );
        const ids: string[] = [];
        for (const a of anchors) {
          const href = a.getAttribute('href') || '';
          const m = href.match(/\/(?:collection|mix\/detail)\/(\d{10,})/);
          if (m && m[1]) ids.push(m[1]);
        }
        return ids;
      });
      for (const mId of domMixIds) {
        discoveredMixIds.add(mId);
      }
    }

    if (!seriesTitle) {
      const titleText = await page.title().catch(() => '');
      if (titleText && !titleText.includes('验证')) {
        seriesTitle = titleText
          .replace(/的抖音 - 抖音/g, '')
          .replace(/ - 抖音/g, '')
          .trim();
      }
    }

    const cacheSeeds: Array<{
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
    }> = [];

    for (const item of postsMap.values()) {
      const awemeId = item.aweme_id || item.id;
      if (!awemeId) continue;
      const desc = item.desc?.trim() || `Douyin_${awemeId}`;
      const mixInfo = item.mix_info;
      if (!seriesTitle && mixInfo?.mix_name) {
        seriesTitle = mixInfo.mix_name;
      }
      const epTag = mixInfo?.statis?.current_episode;
      const videoObj = item.video;
      const cover = videoObj?.cover?.url_list?.[0] || videoObj?.origin_cover?.url_list?.[0];
      const durMs = videoObj?.duration;
      const durationSec = durMs ? Math.round(durMs > 10000 ? durMs / 1000 : durMs) : undefined;
      const hdUrl = videoObj?.play_addr?.url_list?.[0];
      if (typeof hdUrl === 'string' && hdUrl.startsWith('http')) {
        cacheSeeds.push({
          awemeId: String(awemeId),
          title: desc,
          author: item.author?.nickname || seriesTitle || undefined,
          durationSec,
          thumbUrl: cover,
          hdUrl,
          hdSizeBytes: videoObj?.play_addr?.data_size,
          sdUrl: videoObj?._sdUrl,
          sdSizeBytes: videoObj?._sdSizeBytes,
          audioUrl: item.music?.play_url?.url_list?.[0],
        });
      }

      candidates.push({
        url: `https://www.douyin.com/video/${awemeId}`,
        title: desc,
        durationSec,
        thumbnailUrl: cover,
        explicitIndex: typeof epTag === 'number' ? epTag : undefined,
      });
    }

    if (cacheSeeds.length > 0) {
      seedDouyinMediaCache(cacheSeeds);
      for (const seed of cacheSeeds) {
        mediaByAwemeId.set(seed.awemeId, seed);
      }
    }

    // Only expand mixes additionally when not already collecting a complete profile feed
    if (!isProfile || candidates.length === 0) {
      for (const mId of discoveredMixIds) {
        try {
          const mixRes = await fetchDouyinMixItems(mId);
          if (mixRes.seriesTitle && !seriesTitle) {
            seriesTitle = mixRes.seriesTitle;
          }
          for (const ep of mixRes.candidates) {
            candidates.push(ep);
          }
        } catch {}
      }
    }

    // Fallback: If still 0, parse DOM video anchor cards
    if (candidates.length === 0) {
      const domVideos = await page.evaluate(() => {
        const anchors = Array.from(document.querySelectorAll('a[href*="/video/"]'));
        const list: Array<{ url: string; title: string }> = [];
        for (const a of anchors) {
          const href = a.getAttribute('href');
          if (!href) continue;
          const fullUrl = href.startsWith('http') ? href : `https://www.douyin.com${href}`;
          const title = a.textContent?.trim() || a.getAttribute('title') || '';
          list.push({ url: fullUrl, title });
        }
        return list;
      });

      for (const v of domVideos) {
        const match = v.url.match(/\/video\/(\d{12,})/);
        if (!match) continue;
        candidates.push({
          url: `https://www.douyin.com/video/${match[1]}`,
          title: v.title || `Douyin_${match[1]}`,
        });
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return { candidates, seriesTitle, mediaByAwemeId };
}

async function extractDouyinEpisodes(url: string): Promise<ExtractEpisodesResponse> {
  let finalUrl = url;
  try {
    const fetched = await safeFetch(url, { headers: { 'User-Agent': DESKTOP_UA }, timeoutMs: 12000 });
    finalUrl = fetched.finalUrl;
  } catch {
    finalUrl = url;
  }

  const parsed = new URL(finalUrl);
  let mixId =
    parsed.pathname.match(/\/(?:collection|mix\/detail)\/(\d{10,})/)?.[1] ||
    parsed.searchParams.get('mix_id') ||
    '';
  let secUid =
    parsed.pathname.match(/\/(?:share\/)?user\/([^/?#]+)/)?.[1] ||
    parsed.searchParams.get('sec_uid') ||
    '';
  const singleVideoId =
    parsed.searchParams.get('vid') ||
    finalUrl.match(/\/video\/(\d+)/)?.[1] ||
    parsed.searchParams.get('modal_id') ||
    '';

  let seriesTitle = '';
  let seedTitle: string | undefined;
  let candidates: RawEpisodeCandidate[] = [];
  let defaultNewestFirst = true;
  let sourceKind: 'playlist' | 'profile' | 'episode' = mixId
    ? 'playlist'
    : secUid
    ? 'profile'
    : 'episode';

  // Fetch official Douyin creator profile metadata if secUid is known
  const userInfoPromise = secUid ? fetchDouyinUserInfo(secUid) : Promise.resolve(null);

  // If user pasted a single Part 1 video or modal_id, extract its description + mix_id + author sec_uid via share page
  if (singleVideoId && !mixId && !secUid) {
    try {
      const shareUrl = `https://www.iesdouyin.com/share/video/${singleVideoId}/`;
      const { response } = await safeFetch(shareUrl, {
        headers: { 'User-Agent': DESKTOP_UA },
        timeoutMs: 12000,
      });
      if (response.ok) {
        const html = await response.text();
        const routerMatch = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})<\/script>/);
        if (routerMatch) {
          const routerJson = JSON.parse(routerMatch[1]) as {
            loaderData?: Record<
              string,
              {
                videoInfoRes?: {
                  item_list?: Array<{
                    desc?: string;
                    author?: { sec_uid?: string; nickname?: string };
                    mix_info?: { mix_id?: string; mix_name?: string };
                  }>;
                };
              }
            >;
          };
          const item = Object.values(routerJson.loaderData ?? {}).find(
            (v) => v?.videoInfoRes?.item_list?.length
          )?.videoInfoRes?.item_list?.[0];
          if (item) {
            seedTitle = item.desc?.trim() || undefined;
            if (item.mix_info?.mix_id) {
              mixId = item.mix_info.mix_id;
              seriesTitle = item.mix_info.mix_name || '';
              sourceKind = 'playlist';
            }
            if (item.author?.sec_uid) {
              secUid = item.author.sec_uid;
              if (!mixId) {
                sourceKind = 'profile';
              }
            }
            if (!seriesTitle && item.author?.nickname) {
              seriesTitle = item.author.nickname;
            }
          }
        }
      }
    } catch {
      // Fall through to playwright scrape
    }
  }

  // If we have mixId, fetch mix items via iesdouyin api
  if (mixId) {
    try {
      const mixRes = await fetchDouyinMixItems(mixId);
      candidates = mixRes.candidates;
      if (mixRes.seriesTitle) seriesTitle = mixRes.seriesTitle;
      defaultNewestFirst = false;
      sourceKind = 'playlist';
    } catch {
      // Fall through
    }
  }

  const userInfo = await userInfoPromise;
  if (userInfo?.nickname && !seriesTitle) {
    seriesTitle = userInfo.nickname;
  }

  // If we have secUid or singleVideoId, launch Playwright headless to reliably scrape the creator profile / modal
  let mediaByAwemeId = new Map<string, Omit<CachedDouyinMedia, 'cachedAt'>>();
  if (candidates.length === 0 && (secUid || singleVideoId)) {
    const targetProfileUrl = secUid
      ? `https://www.iesdouyin.com/share/user/${encodeURIComponent(secUid)}`
      : `https://www.douyin.com/jingxuan?modal_id=${singleVideoId}`;
    const scraped = await scrapeDouyinViaPlaywright(
      targetProfileUrl,
      secUid || undefined,
      sourceKind === 'profile'
    );
    candidates = scraped.candidates;
    mediaByAwemeId = scraped.mediaByAwemeId;
    if (!seriesTitle && scraped.seriesTitle) {
      seriesTitle = scraped.seriesTitle;
    }
    defaultNewestFirst = true;
  }

  if (candidates.length === 0) {
    throw new Error(
      'រកមិនឃើញបញ្ជីភាគ Douyin ទេ — សូមបិទភ្ជាប់តំណ Collection/Mix, តំណ Profile អ្នកបង្ហោះ ឬតំណភាគទី ១។'
    );
  }

  const { episodes, detectedNumberedCount } = sortAndNumberEpisodes(
    candidates,
    'douyin',
    defaultNewestFirst
  );

  if (mediaByAwemeId.size > 0) {
    await Promise.all(
      episodes.map(async (ep) => {
        const awemeId = ep.url.match(/\/video\/(\d+)/)?.[1];
        if (!awemeId) return;
        const seed = mediaByAwemeId.get(awemeId);
        if (!seed) return;
        const resolved: ResolvedVideo | null = await buildResolvedFromCachedDouyin(
          ep.url,
          seed,
          ep.id
        );
        if (resolved) {
          ep.resolvedVideo = resolved;
        }
      })
    );
  }

  const detectedSeriesKeyword =
    sourceKind === 'episode' ? deriveSeriesKeyword(seedTitle, episodes) : undefined;

  return {
    seriesTitle: seriesTitle || 'បញ្ជីរឿង Douyin',
    platform: 'douyin',
    sourceUrl: url,
    totalCount: episodes.length,
    detectedNumberedCount,
    sourceKind,
    detectedSeriesKeyword,
    episodes,
  };
}

async function fetchDouyinMixItems(mixId: string): Promise<{
  candidates: RawEpisodeCandidate[];
  seriesTitle: string;
}> {
  const candidates: RawEpisodeCandidate[] = [];
  let seriesTitle = '';
  let cursor = 0;
  let page = 0;

  while (page < 15 && candidates.length < 300) {
    page += 1;
    const apiUrl = `https://www.iesdouyin.com/web/api/v2/mix/item/list/?mix_id=${encodeURIComponent(
      mixId
    )}&count=20&cursor=${cursor}`;
    const { response } = await safeFetch(apiUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.iesdouyin.com/',
      },
      timeoutMs: 15000,
    });

    if (!response.ok) break;
    const json = (await response.json()) as {
      has_more?: boolean;
      cursor?: number;
      aweme_list?: Array<{
        aweme_id?: string;
        desc?: string;
        mix_info?: { mix_name?: string; statis?: { current_episode?: number } };
        video?: { duration?: number; cover?: { url_list?: string[] } };
      }>;
    };

    const list = json.aweme_list;
    if (!Array.isArray(list) || list.length === 0) break;

    for (const item of list) {
      if (!item.aweme_id) continue;
      if (!seriesTitle && item.mix_info?.mix_name) {
        seriesTitle = item.mix_info.mix_name;
      }
      const epTag = item.mix_info?.statis?.current_episode;
      const rawDesc = item.desc?.trim() || '';
      const title = rawDesc || (epTag ? `ភាគ ${epTag}` : `Douyin_${item.aweme_id}`);
      candidates.push({
        url: `https://www.douyin.com/video/${item.aweme_id}`,
        title,
        durationSec: item.video?.duration ? Math.round(item.video.duration / 1000) : undefined,
        thumbnailUrl: item.video?.cover?.url_list?.[0],
        explicitIndex: epTag,
      });
    }

    if (!json.has_more || typeof json.cursor !== 'number' || json.cursor === cursor) break;
    cursor = json.cursor;
  }

  return { candidates, seriesTitle };
}

function decodeJsonText(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/"/g, '\\"')}"`) as string;
  } catch {
    return raw.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
  }
}

function scanFacebookHtmlForVideos(
  html: string,
  baseUrl: string
): {
  seriesTitle: string;
  seedTitle?: string;
  pageVideosUrl?: string;
  candidates: RawEpisodeCandidate[];
} {
  const $ = cheerio.load(html);
  const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || '';
  const seriesTitle = ogTitle || $('title').text().trim() || 'បញ្ជីវីដេអូ Facebook';
  const ogUrl = $('meta[property="og:url"]').attr('content')?.trim() || baseUrl;

  let pageVideosUrl: string | undefined;
  const pageFromOg = ogUrl.match(/https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\/([^/?#]+)\/(?:videos|posts|reels)/i);
  if (pageFromOg?.[1] && !['watch', 'reel', 'share', 'groups'].includes(pageFromOg[1].toLowerCase())) {
    pageVideosUrl = `https://www.facebook.com/${pageFromOg[1]}/videos`;
  }

  const candidates: RawEpisodeCandidate[] = [];
  const seenVideoIds = new Set<string>();

  $('a[href]').each((_idx, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    let absUrl = '';
    try {
      absUrl = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    const vidMatch =
      absUrl.match(/\/(?:videos|reel)\/(\d{8,})/) || absUrl.match(/[?&]v=(\d{8,})/);
    if (!vidMatch) return;
    const vid = vidMatch[1];
    if (seenVideoIds.has(vid)) return;
    seenVideoIds.add(vid);

    const anchorTitle =
      $(el).attr('aria-label')?.trim() ||
      $(el).text().replace(/\s+/g, ' ').trim() ||
      `Facebook_${vid}`;
    const canonical = absUrl.includes('/reel/')
      ? `https://www.facebook.com/reel/${vid}`
      : `https://www.facebook.com/watch/?v=${vid}`;
    candidates.push({ url: canonical, title: anchorTitle });
  });

  const relayMatches = [
    ...html.matchAll(
      /"video_id":"(\d{8,})"[^}]{0,500}?"(?:title|name|message)":\{"text":"([^"]{1,160})"/g
    ),
  ];
  for (const m of relayMatches) {
    const vid = m[1];
    if (seenVideoIds.has(vid)) continue;
    seenVideoIds.add(vid);
    candidates.push({
      url: `https://www.facebook.com/watch/?v=${vid}`,
      title: decodeJsonText(m[2]),
    });
  }

  const rawLinkMatches = [
    ...html.matchAll(
      /(?:https?:\\\/\\\/www\.facebook\.com)?\\?\/(?:[^"'\s\\]+\/)?(?:videos|reel)\\?\/(\d{10,})/g
    ),
    ...html.matchAll(/\/watch\/\?v=(\d{10,})/g),
  ];
  for (const m of rawLinkMatches) {
    const vid = m[1];
    if (seenVideoIds.has(vid)) continue;
    seenVideoIds.add(vid);
    candidates.push({
      url: `https://www.facebook.com/watch/?v=${vid}`,
      title: `Facebook_${vid}`,
    });
  }

  return { seriesTitle, seedTitle: ogTitle || undefined, pageVideosUrl, candidates };
}

async function extractFacebookEpisodes(url: string): Promise<ExtractEpisodesResponse> {
  const fetchHeaders = {
    'User-Agent': DESKTOP_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,km;q=0.8',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
  };

  const parsedInitial = new URL(url);
  let targetUrl = url;
  if (
    /^\/[^/]+\/?$/.test(parsedInitial.pathname) &&
    !/\/(?:watch|reel|share)\b/i.test(parsedInitial.pathname)
  ) {
    targetUrl = `${parsedInitial.origin}${parsedInitial.pathname.replace(/\/$/, '')}/videos`;
  } else if (parsedInitial.pathname === '/profile.php' && parsedInitial.searchParams.has('id')) {
    const pid = parsedInitial.searchParams.get('id');
    targetUrl = `${parsedInitial.origin}/profile.php?id=${encodeURIComponent(pid || '')}&sk=videos`;
  }

  const { response, finalUrl } = await safeFetch(targetUrl, {
    headers: fetchHeaders,
    timeoutMs: 16000,
  });

  if (!response.ok) {
    throw new Error('មិនអាចបើកទំព័រ Facebook នេះបានទេ (សូមប្រាកដថាជាសាធារណៈ Public)');
  }

  const html = await response.text();
  const scan = scanFacebookHtmlForVideos(html, finalUrl);
  let { seriesTitle, candidates } = scan;
  const sourceKind: 'playlist' | 'profile' | 'episode' =
    url.includes('/videos/') || url.includes('/watch') || url.includes('/reel/')
      ? 'episode'
      : 'profile';

  if (candidates.length <= 1 && scan.pageVideosUrl && scan.pageVideosUrl !== finalUrl) {
    try {
      const pageRes = await safeFetch(scan.pageVideosUrl, {
        headers: fetchHeaders,
        timeoutMs: 15000,
      });
      if (pageRes.response.ok) {
        const pageHtml = await pageRes.response.text();
        const pageScan = scanFacebookHtmlForVideos(pageHtml, pageRes.finalUrl);
        if (pageScan.candidates.length > candidates.length) {
          candidates = pageScan.candidates;
          seriesTitle = pageScan.seriesTitle || seriesTitle;
        }
      }
    } catch {
      // Keep original scan results
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      'រកមិនឃើញបញ្ជីភាគសាធារណៈលើទំព័រ Facebook នេះទេ (ទំព័រអាចទាមទារ Login ឬមានវីដេអូឯកជន)។'
    );
  }

  const { episodes, detectedNumberedCount } = sortAndNumberEpisodes(candidates, 'facebook', false);
  const detectedSeriesKeyword =
    sourceKind === 'episode' ? deriveSeriesKeyword(scan.seedTitle, episodes) : undefined;

  return {
    seriesTitle,
    platform: 'facebook',
    sourceUrl: url,
    totalCount: episodes.length,
    detectedNumberedCount,
    sourceKind,
    detectedSeriesKeyword,
    episodes,
  };
}

export async function extractSeriesEpisodes(
  validatedUrl: string,
  platform: Platform
): Promise<ExtractEpisodesResponse> {
  if (platform === 'youtube') {
    return extractYoutubeEpisodes(validatedUrl);
  }
  if (platform === 'tiktok') {
    return extractTiktokEpisodes(validatedUrl);
  }
  if (platform === 'douyin') {
    return extractDouyinEpisodes(validatedUrl);
  }
  return extractFacebookEpisodes(validatedUrl);
}
