import { execFileSync } from 'node:child_process';
import { JSDOM } from 'jsdom';
import { Innertube, Platform, UniversalCache } from 'youtubei.js';
import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import { WebPoMinter } from 'bgutils-js/webpo';
import { Ytdl } from '@distube/ytdl-core';
import { assertPublicUrl, safeFetch } from './security.ts';

export interface RawYoutubeStream {
  url: string;
  mimeType: string;
  qualityLabel?: string;
  height?: number;
  bitrate?: number;
  contentLength?: number | string | null;
  hasVideo: boolean;
  hasAudio: boolean;
  isDubbed?: boolean;
  isAutoDubbed?: boolean;
}

export interface YoutubeCandidate {
  quality: string;
  label: string;
  ext: string;
  mimeType: string;
  mediaUrl: string;
  audioUrl?: string;
  filesizeLabel?: string;
  rank: number;
}

export interface YoutubeExtractResult {
  videoId: string;
  title: string;
  author?: string;
  durationSec?: number;
  thumbUrl?: string;
  candidates: YoutubeCandidate[];
  userAgent?: string;
}

export class YoutubeBotCheckError extends Error {
  readonly code = 'BOT_CHECK';
  constructor(message: string) {
    super(message);
    this.name = 'YoutubeBotCheckError';
  }
}

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const ANDROID_YT_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip';
const BOTGUARD_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const WAA_API_KEY = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';

let shimInitialized = false;
function ensureYoutubeJsEvalShim(): void {
  if (shimInitialized) return;
  shimInitialized = true;
  Platform.shim.eval = async (data, env) => {
    const properties: string[] = [];
    if (env.n) {
      properties.push(`n: exportedVars.nFunction(${JSON.stringify(String(env.n))})`);
    }
    if (env.sig) {
      properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(String(env.sig))})`);
    }
    const code = `${data.output}\nreturn { ${properties.join(', ')} };`;
    return new Function(code)() as Record<string, unknown>;
  };
}

let cachedFfmpegAvailable: boolean | null = null;
export function hasFfmpegBinary(): boolean {
  if (process.env.VERCEL === '1' || process.env.VERCEL === 'true') {
    return false;
  }
  if (cachedFfmpegAvailable !== null) {
    return cachedFfmpegAvailable;
  }
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 2500 });
    cachedFfmpegAvailable = true;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export function extractYoutubeId(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    const v = parsed.searchParams.get('v');
    if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

    const match = parsed.pathname.match(/\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function parseYoutubeCookiesEnv(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // Detect Netscape cookies.txt format (tab-separated lines with domain in column 0)
  const lines = trimmed.split(/\r?\n/);
  const netscapePairs: string[] = [];
  let sawNetscapeLine = false;

  for (const line of lines) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) {
      if (clean.includes('Netscape HTTP Cookie File')) {
        sawNetscapeLine = true;
      }
      continue;
    }
    const cols = clean.split('\t');
    if (cols.length >= 7) {
      sawNetscapeLine = true;
      const domain = cols[0].toLowerCase();
      const name = cols[5]?.trim();
      const value = cols[6]?.trim();
      if (
        name &&
        value !== undefined &&
        (domain.includes('youtube.com') || domain.includes('google.com') || domain.includes('youtu.be'))
      ) {
        netscapePairs.push(`${name}=${value}`);
      }
    }
  }

  if (sawNetscapeLine) {
    return netscapePairs.length > 0 ? netscapePairs.join('; ') : undefined;
  }

  return trimmed.replace(/[\r\n]+/g, ' ').trim() || undefined;
}

export function classifyYoutubeFailure(reasons: string[]): 'bot_check' | 'unavailable' | 'unknown' {
  const combined = reasons.join(' | ').toLowerCase();
  if (!combined) return 'unknown';

  if (
    combined.includes('not a bot') ||
    combined.includes('confirm you') ||
    combined.includes('bot check') ||
    combined.includes('login_required') ||
    combined.includes('sign in') ||
    combined.includes('403') ||
    combined.includes('sorry') ||
    combined.includes('unusual traffic')
  ) {
    return 'bot_check';
  }

  if (
    combined.includes('private') ||
    combined.includes('unavailable') ||
    combined.includes('removed') ||
    combined.includes('copyright') ||
    combined.includes('age') ||
    combined.includes('terminated')
  ) {
    return 'unavailable';
  }

  return 'unknown';
}

function formatBytesCompact(bytes?: number | string | null): string | undefined {
  if (bytes === undefined || bytes === null || bytes === '') return undefined;
  const num = typeof bytes === 'string' ? Number(bytes) : bytes;
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const mb = num / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(num / 1024)} KB`;
}

function sumContentLengths(
  a?: number | string | null,
  b?: number | string | null
): number | undefined {
  const na = typeof a === 'string' ? Number(a) : typeof a === 'number' ? a : 0;
  const nb = typeof b === 'string' ? Number(b) : typeof b === 'number' ? b : 0;
  if (!Number.isFinite(na) || !Number.isFinite(nb) || na <= 0) return undefined;
  return na + (nb > 0 ? nb : 0);
}

export function selectYoutubeCandidates(input: {
  muxedFormats: RawYoutubeStream[];
  adaptiveFormats: RawYoutubeStream[];
  hasFfmpeg: boolean;
}): YoutubeCandidate[] {
  const candidates: YoutubeCandidate[] = [];
  const coveredHeights = new Set<number>();

  // 1. Muxed MP4 streams (work directly on both Cloud Run and Vercel Serverless)
  for (const fmt of input.muxedFormats) {
    if (!fmt.url || !fmt.hasVideo || !fmt.hasAudio) continue;
    const mime = (fmt.mimeType || '').toLowerCase();
    if (!mime.includes('mp4')) continue;
    const height = fmt.height ?? 360;
    const qLabel = fmt.qualityLabel || `${height}p`;
    coveredHeights.add(height);
    candidates.push({
      quality: qLabel,
      label: `MP4 · ${qLabel}`,
      ext: 'mp4',
      mimeType: 'video/mp4',
      mediaUrl: fmt.url,
      filesizeLabel: formatBytesCompact(fmt.contentLength),
      rank: height * 10 + 5,
    });
  }

  // 2. Pick best M4A (AAC) audio stream (preferring original / non-dubbed)
  const audioCandidates = input.adaptiveFormats
    .filter((fmt) => {
      if (!fmt.url || fmt.hasVideo || !fmt.hasAudio) return false;
      const mime = (fmt.mimeType || '').toLowerCase();
      return mime.includes('audio/mp4') || mime.includes('mp4a');
    })
    .sort((a, b) => {
      const aDub = a.isDubbed || a.isAutoDubbed ? 1 : 0;
      const bDub = b.isDubbed || b.isAutoDubbed ? 1 : 0;
      if (aDub !== bDub) return aDub - bDub;
      return (b.bitrate ?? 0) - (a.bitrate ?? 0);
    });

  const bestAudio = audioCandidates[0];

  // 3. Adaptive video/mp4 streams
  const adaptiveVideos = input.adaptiveFormats
    .filter((fmt) => {
      if (!fmt.url || !fmt.hasVideo || fmt.hasAudio) return false;
      const mime = (fmt.mimeType || '').toLowerCase();
      return mime.includes('video/mp4');
    })
    .sort((a, b) => {
      const heightDiff = (b.height ?? 0) - (a.height ?? 0);
      if (heightDiff !== 0) return heightDiff;
      const aH264 = (a.mimeType || '').toLowerCase().includes('avc1') ? 1 : 0;
      const bH264 = (b.mimeType || '').toLowerCase().includes('avc1') ? 1 : 0;
      if (aH264 !== bH264) return bH264 - aH264;
      return (b.bitrate ?? 0) - (a.bitrate ?? 0);
    });

  const pickedAdaptiveHeights = new Set<number>();
  for (const fmt of adaptiveVideos) {
    const height = fmt.height ?? 0;
    if (height < 240 || height > 2160) continue;
    if (coveredHeights.has(height) || pickedAdaptiveHeights.has(height)) continue;
    pickedAdaptiveHeights.add(height);

    const qLabel = fmt.qualityLabel || `${height}p`;
    if (input.hasFfmpeg && bestAudio?.url) {
      candidates.push({
        quality: qLabel,
        label: `MP4 · ${qLabel}`,
        ext: 'mp4',
        mimeType: 'video/mp4',
        mediaUrl: fmt.url,
        audioUrl: bestAudio.url,
        filesizeLabel: formatBytesCompact(
          sumContentLengths(fmt.contentLength, bestAudio.contentLength)
        ),
        rank: height * 10,
      });
    } else if (candidates.length === 0 || height <= 1080) {
      // Only expose video-only fallback when no muxed formats are available
      if (input.muxedFormats.filter((m) => (m.mimeType || '').toLowerCase().includes('mp4')).length === 0) {
        candidates.push({
          quality: `${qLabel}_video`,
          label: `MP4 · ${qLabel} (វីដេអូសុទ្ធ)`,
          ext: 'mp4',
          mimeType: 'video/mp4',
          mediaUrl: fmt.url,
          filesizeLabel: formatBytesCompact(fmt.contentLength),
          rank: height * 10 - 2,
        });
      }
    }
  }

  // 4. Add M4A audio-only option
  if (bestAudio?.url) {
    candidates.push({
      quality: 'audio',
      label: 'M4A · សំឡេងសុទ្ធ (Audio)',
      ext: 'm4a',
      mimeType: 'audio/mp4',
      mediaUrl: bestAudio.url,
      filesizeLabel: formatBytesCompact(bestAudio.contentLength),
      rank: 1,
    });
  }

  const seenQuality = new Set<string>();
  return candidates
    .sort((a, b) => b.rank - a.rank)
    .filter((item) => {
      if (seenQuality.has(item.quality)) return false;
      seenQuality.add(item.quality);
      return true;
    });
}

let cachedMinter: { minter: WebPoMinter; expiresAt: number } | null = null;
let minterPromise: Promise<WebPoMinter | null> | null = null;

async function getBotGuardMinter(): Promise<WebPoMinter | null> {
  if (cachedMinter && Date.now() < cachedMinter.expiresAt) {
    return cachedMinter.minter;
  }
  if (minterPromise) return minterPromise;

  minterPromise = (async () => {
    try {
      const globalTarget = globalThis as unknown as {
        window?: unknown;
        document?: unknown;
      };
      if (!globalTarget.window || !globalTarget.document) {
        const dom = new JSDOM('', { url: 'https://www.youtube.com/' });
        globalTarget.window = dom.window;
        globalTarget.document = dom.window.document;
      }

      const challenge = await getChallenge({
        requestKey: BOTGUARD_REQUEST_KEY,
        fetchFunction: fetch,
        useYouTubeAPI: true,
      });

      let interpreterJs =
        challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
      if (!interpreterJs && challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue) {
        const rawUrl = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        const fullUrl = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
        await assertPublicUrl(fullUrl);
        const res = await fetch(fullUrl);
        if (res.ok) {
          interpreterJs = await res.text();
        }
      }

      if (!interpreterJs || !challenge.program || !challenge.globalName) {
        return null;
      }

      new Function(interpreterJs)();
      const bgClient = await BotGuardClient.create({
        program: challenge.program,
        globalName: challenge.globalName,
        globalObject: globalThis,
      });
      const webPoSignalOutput: Parameters<typeof WebPoMinter.create>[1] = [];
      const botguardResponse = await bgClient.snapshot({ webPoSignalOutput });

      const itRes = await fetch(
        'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json+protobuf',
            'x-goog-api-key': WAA_API_KEY,
            'x-user-agent': 'grpc-web-javascript/0.1',
          },
          body: JSON.stringify([BOTGUARD_REQUEST_KEY, botguardResponse]),
        }
      );
      if (!itRes.ok) return null;

      const itJson = (await itRes.json()) as [string?, number?];
      const integrityToken = itJson?.[0];
      if (!integrityToken) return null;

      const minter = await WebPoMinter.create({ integrityToken }, webPoSignalOutput);
      const ttlSecs = typeof itJson[1] === 'number' && itJson[1] > 60 ? itJson[1] : 3600;
      cachedMinter = {
        minter,
        expiresAt: Date.now() + Math.min(ttlSecs * 800, 6 * 60 * 60 * 1000),
      };
      return minter;
    } catch {
      return null;
    } finally {
      minterPromise = null;
    }
  })();

  return minterPromise;
}

interface WatchSessionConfig {
  apiKey: string;
  visitorData: string;
  expiresAt: number;
}
let cachedWatchSession: WatchSessionConfig | null = null;

async function getWatchSessionConfig(
  canonicalUrl: string,
  cookieHeader?: string
): Promise<WatchSessionConfig | null> {
  if (cachedWatchSession && Date.now() < cachedWatchSession.expiresAt) {
    return cachedWatchSession;
  }
  try {
    const { response } = await safeFetch(canonicalUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept-Language': 'en-US,en;q=0.9',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      timeoutMs: 12000,
    });
    if (!response.ok) return null;
    const html = await response.text();
    const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
    const vd = html.match(/"visitorData":"([^"]+)"/)?.[1];
    if (!key || !vd) return null;
    cachedWatchSession = {
      apiKey: key,
      visitorData: vd,
      expiresAt: Date.now() + 25 * 60 * 1000,
    };
    return cachedWatchSession;
  } catch {
    return null;
  }
}

async function fetchYoutubeOEmbed(canonicalUrl: string): Promise<{
  title?: string;
  author?: string;
  thumbUrl?: string;
}> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
    const { response } = await safeFetch(oembedUrl, {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
      timeoutMs: 5000,
    });
    if (!response.ok) return {};
    const data = (await response.json()) as {
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    };
    return {
      title: data.title?.trim() || undefined,
      author: data.author_name?.trim() || undefined,
      thumbUrl: data.thumbnail_url?.trim() || undefined,
    };
  } catch {
    return {};
  }
}

function getCobaltConfig(): { apiUrl: string; apiKey?: string } | null {
  const raw = process.env.COBALT_API_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return {
      apiUrl: parsed.toString().replace(/\/$/, ''),
      apiKey: process.env.COBALT_API_KEY?.trim() || undefined,
    };
  } catch {
    return null;
  }
}

export function isConfiguredCobaltMediaUrl(rawUrl: string): boolean {
  const cfg = getCobaltConfig();
  if (!cfg) return false;
  try {
    const parsed = new URL(rawUrl);
    const cobaltHost = new URL(cfg.apiUrl).hostname.toLowerCase();
    return parsed.hostname.toLowerCase() === cobaltHost;
  } catch {
    return false;
  }
}

async function tryCobaltYoutube(
  canonicalUrl: string,
  title: string
): Promise<YoutubeCandidate[] | null> {
  const cfg = getCobaltConfig();
  if (!cfg) return null;

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': DESKTOP_UA,
    };
    if (cfg.apiKey) {
      headers.Authorization = `Api-Key ${cfg.apiKey}`;
    }

    const { response } = await safeFetch(cfg.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: canonicalUrl,
        videoQuality: '1080',
        filenameStyle: 'basic',
      }),
      timeoutMs: 15000,
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      status?: string;
      url?: string;
      filename?: string;
    };
    if (!data.url || (data.status !== 'tunnel' && data.status !== 'redirect')) {
      return null;
    }
    await assertPublicUrl(data.url);
    return [
      {
        quality: 'HD',
        label: `MP4 · HD (${title.slice(0, 12)})`.replace(/\s*\([^)]*\)$/, ''),
        ext: 'mp4',
        mimeType: 'video/mp4',
        mediaUrl: data.url,
        rank: 10800,
      },
    ];
  } catch {
    return null;
  }
}

export async function extractYoutubeMedia(
  url: string,
  options?: { ffmpegAvailable?: boolean }
): Promise<YoutubeExtractResult> {
  const videoId = extractYoutubeId(url);
  if (!videoId) {
    throw new Error('រកមិនឃើញលេខសម្គាល់វីដេអូ YouTube ទេ');
  }

  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const ffmpegAvailable = options?.ffmpegAvailable ?? hasFfmpegBinary();
  const cookieHeader = parseYoutubeCookiesEnv(
    process.env.YOUTUBE_COOKIES || process.env.YTDL_COOKIE
  );

  let title = `YouTube_${videoId}`;
  let author: string | undefined;
  let durationSec: number | undefined;
  let thumbUrl: string | undefined = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const oembedPromise = fetchYoutubeOEmbed(canonicalUrl);
  const failureReasons: string[] = [];
  let candidates: YoutubeCandidate[] = [];
  let saw403Sorry = false;

  // Strategy 1: youtubei.js + BotGuard PO Token (and optional YOUTUBE_COOKIES)
  try {
    ensureYoutubeJsEvalShim();
    const minter = await getBotGuardMinter();
    const poToken = minter ? await minter.mintAsWebsafeString(videoId).catch(() => undefined) : undefined;
    const watchCfg = await getWatchSessionConfig(canonicalUrl, cookieHeader);

    const yt = await Innertube.create({
      cache: new UniversalCache(false),
      cookie: cookieHeader,
      po_token: poToken,
      visitor_data: watchCfg?.visitorData,
      generate_session_locally: !watchCfg?.visitorData && !cookieHeader,
    });

    type YtClient = NonNullable<NonNullable<Parameters<Innertube['getBasicInfo']>[1]>['client']>;
    const clientsToTry: YtClient[] = cookieHeader
      ? ['WEB', 'TV']
      : ['ANDROID_VR', 'WEB'];

    let botBlockCount = 0;
    for (const client of clientsToTry) {
      if (candidates.length > 0) break;
      try {
        const info = await yt.getBasicInfo(videoId, { client });
        if (info.basic_info?.title) title = info.basic_info.title;
        if (info.basic_info?.author) author = info.basic_info.author;
        if (typeof info.basic_info?.duration === 'number' && info.basic_info.duration > 0) {
          durationSec = info.basic_info.duration;
        }
        const thumbs = info.basic_info?.thumbnail;
        if (thumbs && thumbs.length > 0 && thumbs[0]?.url) {
          thumbUrl = thumbs[0].url;
        }

        const status = info.playability_status?.status;
        const reason = info.playability_status?.reason;
        if (reason) failureReasons.push(`${client}:${status || 'ERR'}:${reason}`);

        if (reason && classifyYoutubeFailure([reason]) === 'bot_check') {
          botBlockCount += 1;
          if (botBlockCount >= 2) break;
          continue;
        }

        const rawMuxed = info.streaming_data?.formats ?? [];
        const rawAdaptive = info.streaming_data?.adaptive_formats ?? [];

        const mapFormat = async (f: (typeof rawMuxed)[number]): Promise<RawYoutubeStream | null> => {
          if (f.is_type_otf) return null;
          let resolvedUrl = '';
          try {
            resolvedUrl = await f.decipher(yt.session.player);
          } catch {
            resolvedUrl = f.url ?? '';
          }
          if (!resolvedUrl) return null;
          return {
            url: resolvedUrl,
            mimeType: f.mime_type || '',
            qualityLabel: f.quality_label,
            height: f.height,
            bitrate: f.bitrate,
            contentLength: f.content_length,
            hasVideo: f.has_video,
            hasAudio: f.has_audio,
            isDubbed: f.is_dubbed,
            isAutoDubbed: f.is_auto_dubbed,
          };
        };

        const muxedStreams = (await Promise.all(rawMuxed.map(mapFormat))).filter(
          (item): item is RawYoutubeStream => item !== null
        );
        const adaptiveStreams = (await Promise.all(rawAdaptive.map(mapFormat))).filter(
          (item): item is RawYoutubeStream => item !== null
        );

        candidates = selectYoutubeCandidates({
          muxedFormats: muxedStreams,
          adaptiveFormats: adaptiveStreams,
          hasFfmpeg: ffmpegAvailable,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failureReasons.push(`${client}:${msg}`);
        if (msg.includes('403')) {
          saw403Sorry = true;
          break;
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failureReasons.push(`ytjs:${msg}`);
  }

  // Strategy 2: Direct modern ANDROID 20.10.38 Innertube call (only if not already 403-throttled)
  if (candidates.length === 0 && !saw403Sorry) {
    try {
      const watchCfg = await getWatchSessionConfig(canonicalUrl, cookieHeader);
      const endpoint = watchCfg?.apiKey
        ? `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(watchCfg.apiKey)}&prettyPrint=false`
        : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

      const { response } = await safeFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': ANDROID_YT_UA,
          ...(watchCfg?.visitorData ? { 'X-Goog-Visitor-Id': watchCfg.visitorData } : {}),
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '20.10.38',
              osName: 'Android',
              osVersion: '15',
              androidSdkVersion: 35,
              hl: 'en',
              gl: 'US',
              ...(watchCfg?.visitorData ? { visitorData: watchCfg.visitorData } : {}),
            },
          },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        timeoutMs: 12000,
      });

      if (response.status === 403) {
        saw403Sorry = true;
        failureReasons.push('ANDROID_20:403');
      } else if (response.ok) {
        const data = (await response.json()) as {
          playabilityStatus?: { status?: string; reason?: string };
          videoDetails?: {
            title?: string;
            author?: string;
            lengthSeconds?: string;
            thumbnail?: { thumbnails?: Array<{ url: string }> };
          };
          streamingData?: {
            formats?: Array<{
              url?: string;
              mimeType?: string;
              qualityLabel?: string;
              height?: number;
              bitrate?: number;
              contentLength?: string;
            }>;
            adaptiveFormats?: Array<{
              url?: string;
              mimeType?: string;
              qualityLabel?: string;
              height?: number;
              bitrate?: number;
              contentLength?: string;
            }>;
          };
        };

        if (data.playabilityStatus?.reason) {
          failureReasons.push(`ANDROID_20:${data.playabilityStatus.reason}`);
        }
        if (data.videoDetails?.title) title = data.videoDetails.title;
        if (data.videoDetails?.author) author = data.videoDetails.author;
        if (data.videoDetails?.lengthSeconds) {
          const sec = Number(data.videoDetails.lengthSeconds);
          if (Number.isFinite(sec)) durationSec = sec;
        }
        const thumbs = data.videoDetails?.thumbnail?.thumbnails;
        if (thumbs && thumbs.length > 0 && thumbs[thumbs.length - 1]?.url) {
          thumbUrl = thumbs[thumbs.length - 1].url;
        }

        const muxedStreams: RawYoutubeStream[] = (data.streamingData?.formats ?? [])
          .filter((f): f is typeof f & { url: string } => Boolean(f.url))
          .map((f) => ({
            url: f.url,
            mimeType: f.mimeType || '',
            qualityLabel: f.qualityLabel,
            height: f.height,
            bitrate: f.bitrate,
            contentLength: f.contentLength,
            hasVideo: true,
            hasAudio: true,
          }));

        const adaptiveStreams: RawYoutubeStream[] = (data.streamingData?.adaptiveFormats ?? [])
          .filter((f): f is typeof f & { url: string } => Boolean(f.url))
          .map((f) => {
            const mime = (f.mimeType || '').toLowerCase();
            return {
              url: f.url,
              mimeType: f.mimeType || '',
              qualityLabel: f.qualityLabel,
              height: f.height,
              bitrate: f.bitrate,
              contentLength: f.contentLength,
              hasVideo: mime.startsWith('video/'),
              hasAudio: mime.startsWith('audio/'),
            };
          });

        candidates = selectYoutubeCandidates({
          muxedFormats: muxedStreams,
          adaptiveFormats: adaptiveStreams,
          hasFfmpeg: ffmpegAvailable,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failureReasons.push(`ANDROID_20:${msg}`);
    }
  }

  // Strategy 3: @distube/ytdl-core fallback (if not already 403-throttled)
  if (candidates.length === 0 && !saw403Sorry) {
    try {
      const ytdlClient = new Ytdl({
        timeoutMs: 12000,
        ...(cookieHeader ? { headers: { Cookie: cookieHeader } } : {}),
      });
      const info = await ytdlClient.getInfo(canonicalUrl);
      if (info.videoDetails?.title) title = info.videoDetails.title;
      if (info.videoDetails?.author?.name) author = info.videoDetails.author.name;
      if (info.videoDetails?.lengthSeconds) {
        const sec = Number(info.videoDetails.lengthSeconds);
        if (Number.isFinite(sec)) durationSec = sec;
      }
      const thumbs = info.videoDetails?.thumbnails;
      if (thumbs && thumbs.length > 0) {
        thumbUrl = thumbs[thumbs.length - 1].url;
      }

      const muxedStreams: RawYoutubeStream[] = info.formats
        .filter((f): f is typeof f & { url: string } => f.hasVideo && f.hasAudio && typeof f.url === 'string' && f.url.length > 0)
        .map((f) => ({
          url: f.url,
          mimeType: f.mimeType || (f.container === 'mp4' ? 'video/mp4' : ''),
          qualityLabel: f.qualityLabel,
          height: f.height,
          bitrate: f.bitrate,
          contentLength: f.contentLength,
          hasVideo: true,
          hasAudio: true,
        }));

      const adaptiveStreams: RawYoutubeStream[] = info.formats
        .filter((f): f is typeof f & { url: string } => !(f.hasVideo && f.hasAudio) && typeof f.url === 'string' && f.url.length > 0)
        .map((f) => ({
          url: f.url,
          mimeType: f.mimeType || '',
          qualityLabel: f.qualityLabel,
          height: f.height,
          bitrate: f.bitrate,
          contentLength: f.contentLength,
          hasVideo: f.hasVideo,
          hasAudio: f.hasAudio,
        }));

      candidates = selectYoutubeCandidates({
        muxedFormats: muxedStreams,
        adaptiveFormats: adaptiveStreams,
        hasFfmpeg: ffmpegAvailable,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failureReasons.push(`ytdl:${msg}`);
    }
  }

  const oembed = await oembedPromise;
  if (title === `YouTube_${videoId}` && oembed.title) title = oembed.title;
  if (!author && oembed.author) author = oembed.author;
  if (oembed.thumbUrl) thumbUrl = oembed.thumbUrl;

  // Strategy 4: Optional COBALT_API_URL fallback when YouTube blocks datacenter IPs
  if (candidates.length === 0) {
    const cobaltCandidates = await tryCobaltYoutube(canonicalUrl, title);
    if (cobaltCandidates && cobaltCandidates.length > 0) {
      candidates = cobaltCandidates;
    }
  }

  if (candidates.length === 0) {
    const kind = classifyYoutubeFailure(failureReasons);
    if (kind === 'bot_check' || saw403Sorry) {
      throw new YoutubeBotCheckError(
        'YouTube កំពុងរាំងខ្ទប់ IP ម៉ាស៊ីនមេ (Bot Check / Sign in to confirm you’re not a bot) — សូមកំណត់ YOUTUBE_COOKIES ឬ COBALT_API_URL ក្នុង Environment Variables របស់ម៉ាស៊ីនមេ។'
      );
    }
    throw new Error(
      'មិនអាចទាញយកទិន្នន័យពីតំណភ្ជាប់ YouTube នេះបានទេ (វីដេអូអាចជាឯកជន ឬត្រូវបានកម្រិត)'
    );
  }

  return {
    videoId,
    title,
    author,
    durationSec,
    thumbUrl,
    candidates,
    userAgent: DESKTOP_UA,
  };
}
