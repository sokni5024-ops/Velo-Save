import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { assertPublicUrl, detectAndValidateUserUrl, safeFetch } from './security.ts';

export type NotubeFormat = 'mp4hd' | 'mp4' | 'm4a';

export interface NotubeLazyTicket {
  srv: string;
  sourceUrl: string;
  format: NotubeFormat;
  nameMp4: string;
  token: string;
}

export type AmpxHost = 'https://amp4.cc' | 'https://amp3.cc';
export type AmpxQuality = '1080p' | '720p' | '480p' | '360p' | '128k';

export interface AmpxLazyTicket {
  host: AmpxHost;
  sourceUrl: string;
  mediaType: 'video' | 'audio';
  format: 'mp4' | 'm4a';
  quality: AmpxQuality;
}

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
  lazyAmpx?: AmpxLazyTicket;
  lazyNotube?: NotubeLazyTicket;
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
async function ensureYoutubeJsEvalShim(): Promise<void> {
  if (shimInitialized) return;
  shimInitialized = true;
  const { Platform } = await import('youtubei.js');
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

type WebPoMinterInstance = Awaited<
  ReturnType<(typeof import('bgutils-js/webpo'))['WebPoMinter']['create']>
>;
let cachedMinter: { minter: WebPoMinterInstance; expiresAt: number } | null = null;
let minterPromise: Promise<WebPoMinterInstance | null> | null = null;

async function getBotGuardMinter(): Promise<WebPoMinterInstance | null> {
  if (cachedMinter && Date.now() < cachedMinter.expiresAt) {
    return cachedMinter.minter;
  }
  if (minterPromise) return minterPromise;

  minterPromise = (async () => {
    try {
      const [{ JSDOM }, { BotGuardClient, getChallenge }, { WebPoMinter }] = await Promise.all([
        import('jsdom'),
        import('bgutils-js/botguard'),
        import('bgutils-js/webpo'),
      ]);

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

let cachedNotubeServer: { srv: string; expiresAt: number } | null = null;

async function getActiveNotubeServer(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedNotubeServer && Date.now() < cachedNotubeServer.expiresAt) {
    return cachedNotubeServer.srv;
  }
  try {
    const { response } = await safeFetch('https://notube.net/en/youtube-app-482', {
      headers: { 'User-Agent': DESKTOP_UA },
      timeoutMs: 8000,
    });
    if (response.ok) {
      const html = await response.text();
      const sMatch =
        html.match(/var\s+s\s*=\s*["']?(\d{1,4})["']?/) ||
        html.match(/https:\/\/s(\d{1,4})\.notube\.net/);
      if (sMatch?.[1] && /^\d{1,4}$/.test(sMatch[1])) {
        cachedNotubeServer = { srv: sMatch[1], expiresAt: Date.now() + 10 * 60 * 1000 };
        return sMatch[1];
      }
    }
  } catch {
    // Fall back to default active cluster node
  }
  return '61';
}

interface NotubeWeightResponse {
  weight_total?: string;
  name_mp4?: string;
  titre_mp4?: string;
  token?: string;
  VevoUSA?: string;
  VideoDuration?: string;
}

function decodeNotubeTitle(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const decoded = decodeURIComponent(raw.replace(/\+/g, ' ')).trim();
    return decoded || undefined;
  } catch {
    return raw.trim() || undefined;
  }
}

async function fetchNotubeWeight(
  srv: string,
  canonicalUrl: string,
  format: NotubeFormat
): Promise<NotubeWeightResponse | null> {
  const { response } = await safeFetch(`https://s${srv}.notube.net/recover_weight.php`, {
    method: 'POST',
    headers: {
      'User-Agent': DESKTOP_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://notube.net',
      Referer: 'https://notube.net/',
    },
    body: new URLSearchParams({
      url: canonicalUrl,
      format,
      lang: 'en',
      subscribed: 'false',
    }).toString(),
    timeoutMs: 10000,
  });
  if (!response.ok) return null;
  const parsed = (await response.json()) as NotubeWeightResponse;
  if (!parsed?.token || !parsed?.name_mp4) return null;
  if (parsed.VevoUSA === '1' || parsed.VideoDuration === '1') return null;
  return parsed;
}

async function fetchNotubeCandidates(
  canonicalUrl: string
): Promise<{ candidates: YoutubeCandidate[]; title?: string } | null> {
  try {
    const srv = await getActiveNotubeServer();
    const specs: Array<{
      format: NotubeFormat;
      quality: string;
      label: string;
      ext: string;
      mimeType: string;
      rank: number;
    }> = [
      {
        format: 'mp4hd',
        quality: 'HD',
        label: 'MP4 · HD (720p/1080p)',
        ext: 'mp4',
        mimeType: 'video/mp4',
        rank: 10800,
      },
      {
        format: 'mp4',
        quality: 'SD',
        label: 'MP4 · SD (360p/480p)',
        ext: 'mp4',
        mimeType: 'video/mp4',
        rank: 4800,
      },
      {
        format: 'm4a',
        quality: 'audio',
        label: 'M4A · សំឡេងសុទ្ធ (Audio)',
        ext: 'm4a',
        mimeType: 'audio/mp4',
        rank: 1,
      },
    ];

    const settled = await Promise.allSettled(
      specs.map((spec) => fetchNotubeWeight(srv, canonicalUrl, spec.format))
    );

    let extractedTitle: string | undefined;
    const candidates: YoutubeCandidate[] = [];

    for (let i = 0; i < specs.length; i += 1) {
      const res = settled[i];
      if (res.status !== 'fulfilled' || !res.value) continue;
      const rw = res.value;
      const spec = specs[i];
      if (!extractedTitle) {
        extractedTitle = decodeNotubeTitle(rw.titre_mp4);
      }
      const weightNum = rw.weight_total ? Number(rw.weight_total) : NaN;
      candidates.push({
        quality: spec.quality,
        label: spec.label,
        ext: spec.ext,
        mimeType: spec.mimeType,
        mediaUrl: `https://s${srv}.notube.net/recover_file.php`,
        lazyNotube: {
          srv,
          sourceUrl: canonicalUrl,
          format: spec.format,
          nameMp4: rw.name_mp4!,
          token: rw.token!,
        },
        filesizeLabel: Number.isFinite(weightNum) && weightNum > 0 ? formatBytesCompact(weightNum) : undefined,
        rank: spec.rank,
      });
    }

    if (candidates.length === 0) return null;
    return { candidates, title: extractedTitle };
  } catch {
    return null;
  }
}

const inFlightNotubeResolves = new Map<string, Promise<string>>();

async function executeNotubeRecoverFile(lazy: NotubeLazyTicket): Promise<string | null> {
  const { response: rfRes } = await safeFetch(`https://s${lazy.srv}.notube.net/recover_file.php`, {
    method: 'POST',
    headers: {
      'User-Agent': DESKTOP_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://notube.net',
      Referer: 'https://notube.net/',
    },
    body: new URLSearchParams({
      url: lazy.sourceUrl,
      format: lazy.format,
      name_mp4: lazy.nameMp4,
      lang: 'en',
      token: lazy.token,
      subscribed: 'false',
      playlist: 'false',
      adblock: 'false',
    }).toString(),
    timeoutMs: 55000,
  });

  if (!rfRes.ok) return null;
  const rfText = await rfRes.text();
  let retour = rfText.trim();
  let token = lazy.token;
  try {
    const parsed = JSON.parse(rfText) as { retour?: string; token?: string };
    if (parsed.retour) retour = parsed.retour;
    if (parsed.token) token = parsed.token;
  } catch {
    // Plain text response
  }

  if (retour !== 'OK' || !token) return null;

  const { response: dlPageRes } = await safeFetch(
    `https://notube.net/en/download?token=${encodeURIComponent(token)}`,
    {
      headers: {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://notube.net/',
      },
      timeoutMs: 12000,
    }
  );
  if (!dlPageRes.ok) return null;
  const dlHtml = await dlPageRes.text();
  const dlMatch =
    dlHtml.match(/id="downloadButton"[^>]*href="([^"]+)"/) ||
    dlHtml.match(/href="(https:\/\/s\d{1,4}\.notube\.net\/download\.php\?[^"]+)"/);
  const dlUrl = dlMatch?.[1]?.replace(/&amp;/g, '&').trim();
  if (!dlUrl) return null;
  await assertPublicUrl(dlUrl);
  return dlUrl;
}

export async function resolveNotubeLazyDownload(lazy: NotubeLazyTicket): Promise<string> {
  if (!/^\d{1,4}$/.test(lazy.srv)) {
    throw new Error('Invalid conversion node');
  }
  if (lazy.format !== 'mp4hd' && lazy.format !== 'mp4' && lazy.format !== 'm4a') {
    throw new Error('Invalid conversion format');
  }
  const urlCheck = detectAndValidateUserUrl(lazy.sourceUrl);
  if (!urlCheck.valid || urlCheck.platform !== 'youtube') {
    throw new Error('Invalid YouTube source URL');
  }

  const dedupeKey = `${lazy.srv}:${lazy.format}:${lazy.token}`;
  const existing = inFlightNotubeResolves.get(dedupeKey);
  if (existing) return existing;

  const promise = (async () => {
    const direct = await executeNotubeRecoverFile(lazy);
    if (direct) return direct;

    // Fallback: if mp4hd fails on this video, try standard mp4 on the same server
    if (lazy.format === 'mp4hd') {
      const sdWeight = await fetchNotubeWeight(lazy.srv, lazy.sourceUrl, 'mp4');
      if (sdWeight?.token && sdWeight?.name_mp4) {
        const sdUrl = await executeNotubeRecoverFile({
          srv: lazy.srv,
          sourceUrl: lazy.sourceUrl,
          format: 'mp4',
          nameMp4: sdWeight.name_mp4,
          token: sdWeight.token,
        });
        if (sdUrl) return sdUrl;
      }
    }

    throw new Error('មិនអាចរៀបចំឯកសារទាញយក YouTube បានទេ សូមព្យាយាមម្តងទៀត');
  })().finally(() => {
    inFlightNotubeResolves.delete(dedupeKey);
  });

  inFlightNotubeResolves.set(dedupeKey, promise);
  return promise;
}

export interface AltchaChallenge {
  algorithm: string;
  challenge: string;
  maxNumber?: number;
  salt: string;
  signature: string;
}

export async function solveAltchaChallenge(ch: AltchaChallenge): Promise<string> {
  if ((ch.algorithm || 'SHA-256').toUpperCase() !== 'SHA-256') {
    throw new Error(`Unsupported ALTCHA algorithm: ${ch.algorithm}`);
  }
  const maxNumber = Math.min(Math.max(Number(ch.maxNumber) || 1_000_000, 1), 2_500_000);
  const startedAt = Date.now();
  let solvedNumber = -1;

  for (let n = 0; n <= maxNumber; n += 1) {
    const hash = crypto
      .createHash('sha256')
      .update(`${ch.salt}${n}`)
      .digest('hex');
    if (hash === ch.challenge) {
      solvedNumber = n;
      break;
    }
    if (n > 0 && n % 100_000 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  if (solvedNumber < 0) {
    throw new Error('Failed to solve ALTCHA challenge');
  }

  return Buffer.from(
    JSON.stringify({
      algorithm: ch.algorithm || 'SHA-256',
      challenge: ch.challenge,
      number: solvedNumber,
      salt: ch.salt,
      signature: ch.signature,
      took: Math.max(1, Date.now() - startedAt),
    }),
    'utf8'
  ).toString('base64');
}

function extractCookiePairs(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  const raw =
    typeof withGetSetCookie.getSetCookie === 'function'
      ? withGetSetCookie.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie') as string]
        : [];
  return raw.map((c) => c.split(';')[0]?.trim()).filter(Boolean);
}

export function buildAmpxCandidates(canonicalUrl: string): YoutubeCandidate[] {
  return [
    {
      quality: 'HD',
      label: 'MP4 · HD (720p)',
      ext: 'mp4',
      mimeType: 'video/mp4',
      mediaUrl: 'https://amp4.cc/convert',
      lazyAmpx: {
        host: 'https://amp4.cc',
        sourceUrl: canonicalUrl,
        mediaType: 'video',
        format: 'mp4',
        quality: '720p',
      },
      rank: 7200,
    },
    {
      quality: 'SD',
      label: 'MP4 · SD (480p)',
      ext: 'mp4',
      mimeType: 'video/mp4',
      mediaUrl: 'https://amp4.cc/convert',
      lazyAmpx: {
        host: 'https://amp4.cc',
        sourceUrl: canonicalUrl,
        mediaType: 'video',
        format: 'mp4',
        quality: '480p',
      },
      rank: 4800,
    },
    {
      quality: 'audio',
      label: 'M4A · សំឡេងសុទ្ធ (Audio)',
      ext: 'm4a',
      mimeType: 'audio/mp4',
      mediaUrl: 'https://amp3.cc/convert',
      lazyAmpx: {
        host: 'https://amp3.cc',
        sourceUrl: canonicalUrl,
        mediaType: 'audio',
        format: 'm4a',
        quality: '128k',
      },
      rank: 1,
    },
  ];
}

const inFlightAmpxResolves = new Map<string, Promise<string>>();
const completedAmpxCache = new Map<string, { url: string; expiresAt: number }>();

async function executeAmpxJob(lazy: AmpxLazyTicket, wsTimeoutMs: number): Promise<string> {
  const { response: homeRes } = await safeFetch(`${lazy.host}/`, {
    headers: { 'User-Agent': DESKTOP_UA },
    timeoutMs: 12000,
  });
  if (!homeRes.ok) {
    throw new Error(`Ampx home HTTP ${homeRes.status}`);
  }
  const homeCookies = extractCookiePairs(homeRes.headers);
  const html = await homeRes.text();
  const csrfToken = html.match(/<meta\s+name="csrf-token"\s+content="([^"]+)"/i)?.[1];
  if (!csrfToken) {
    throw new Error('Missing CSRF token');
  }

  const { response: capRes } = await safeFetch(`${lazy.host}/captcha?context=POST:/convert`, {
    headers: {
      'User-Agent': DESKTOP_UA,
      Cookie: homeCookies.join('; '),
      Accept: 'application/json',
      Referer: `${lazy.host}/`,
    },
    timeoutMs: 10000,
  });
  if (!capRes.ok) {
    throw new Error(`Captcha HTTP ${capRes.status}`);
  }
  const capCookies = extractCookiePairs(capRes.headers);
  const allCookies = [...homeCookies, ...capCookies].join('; ');
  const challenge = (await capRes.json()) as AltchaChallenge;
  const altchaPayload = await solveAltchaChallenge(challenge);

  const form = new FormData();
  form.append('url', lazy.sourceUrl);
  form.append('type', lazy.mediaType);
  form.append('format', lazy.format);
  form.append('quality', lazy.quality);
  form.append('playlist', 'false');
  form.append('altcha', altchaPayload);
  form.append('altcha_context', 'POST:/convert');
  form.append('company_website', '');
  form.append('_token', csrfToken);

  const convRes = await fetch(`${lazy.host}/convert`, {
    method: 'POST',
    headers: {
      'User-Agent': DESKTOP_UA,
      Cookie: allCookies,
      Accept: 'application/json',
      Origin: lazy.host,
      Referer: `${lazy.host}/`,
      'X-CSRF-TOKEN': csrfToken,
    },
    body: form,
    signal: AbortSignal.timeout(15000),
  });
  if (!convRes.ok) {
    throw new Error(`Convert HTTP ${convRes.status}`);
  }

  const convJson = (await convRes.json()) as {
    ok?: boolean;
    data?: { token?: string; ws_token?: string };
  };
  const jid = convJson?.data?.token;
  const wsToken = convJson?.data?.ws_token;
  if (!convJson?.ok || !jid || !wsToken) {
    throw new Error('Missing conversion job token');
  }

  const wsUrl = `${lazy.host.replace('https://', 'wss://')}/ws`;
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, 'json');
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      } catch {
        // Ignore close errors
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const timer = setTimeout(() => fail(new Error('Conversion timed out')), wsTimeoutMs);

    ws.onopen = () => {
      ws.send(JSON.stringify({ jid, token: wsToken }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          event?: string;
          status?: string;
          state?: string;
          done?: boolean;
          message?: string;
        };
        const evName = (msg.event || msg.status || msg.state || '').toLowerCase();
        if ((evName === 'file' || evName === 'completed') && msg.done) {
          succeed();
        } else if (evName === 'error' || evName === 'failed') {
          fail(new Error(msg.message || 'Conversion failed'));
        }
      } catch {
        // Ignore malformed progress packet
      }
    };

    ws.onerror = () => fail(new Error('WebSocket connection error'));
    ws.onclose = () => {
      if (!settled) {
        fail(new Error('WebSocket closed before completion'));
      }
    };
  });

  const downloadUrl = `${lazy.host}/d/${encodeURIComponent(jid)}`;
  await assertPublicUrl(downloadUrl);
  return downloadUrl;
}

export async function resolveAmpxLazyDownload(lazy: AmpxLazyTicket): Promise<string> {
  if (lazy.host !== 'https://amp4.cc' && lazy.host !== 'https://amp3.cc') {
    throw new Error('Invalid converter host');
  }
  if (lazy.mediaType !== 'video' && lazy.mediaType !== 'audio') {
    throw new Error('Invalid converter mediaType');
  }
  if (lazy.format !== 'mp4' && lazy.format !== 'm4a') {
    throw new Error('Invalid converter format');
  }
  const urlCheck = detectAndValidateUserUrl(lazy.sourceUrl);
  if (!urlCheck.valid || urlCheck.platform !== 'youtube') {
    throw new Error('Invalid YouTube source URL');
  }

  const cacheKey = `${lazy.host}:${lazy.format}:${lazy.quality}:${lazy.sourceUrl}`;
  const cached = completedAmpxCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.url;
  }

  const inFlight = inFlightAmpxResolves.get(cacheKey);
  if (inFlight) return inFlight;

  const isVercel = process.env.VERCEL === '1' || process.env.VERCEL === 'true';
  const primaryTimeoutMs = isVercel ? 24_000 : 90_000;

  const promise = (async () => {
    try {
      const url = await executeAmpxJob(lazy, primaryTimeoutMs);
      completedAmpxCache.set(cacheKey, { url, expiresAt: Date.now() + 15 * 60 * 1000 });
      return url;
    } catch (primaryErr) {
      // Automatic fallback from 720p/1080p down to fast 480p if HD fails or takes too long
      if (lazy.mediaType === 'video' && (lazy.quality === '720p' || lazy.quality === '1080p')) {
        try {
          const sdUrl = await executeAmpxJob(
            { ...lazy, quality: '480p' },
            isVercel ? 22_000 : 60_000
          );
          completedAmpxCache.set(cacheKey, { url: sdUrl, expiresAt: Date.now() + 15 * 60 * 1000 });
          return sdUrl;
        } catch {
          // Fall through to secondary fallback
        }
      }

      // Secondary fallback to noTube if ampx fails
      try {
        const notube = await fetchNotubeCandidates(lazy.sourceUrl);
        const match = notube?.candidates.find((c) =>
          lazy.mediaType === 'audio' ? c.quality === 'audio' : c.quality === 'SD' || c.quality === 'HD'
        );
        if (match?.lazyNotube) {
          const ntUrl = await resolveNotubeLazyDownload(match.lazyNotube);
          completedAmpxCache.set(cacheKey, { url: ntUrl, expiresAt: Date.now() + 15 * 60 * 1000 });
          return ntUrl;
        }
      } catch {
        // Ignore secondary failure
      }

      throw primaryErr instanceof Error
        ? primaryErr
        : new Error('មិនអាចរៀបចំឯកសារទាញយក YouTube បានទេ សូមព្យាយាមម្តងទៀត');
    }
  })().finally(() => {
    inFlightAmpxResolves.delete(cacheKey);
  });

  inFlightAmpxResolves.set(cacheKey, promise);
  return promise;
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

  // Strategy 1: youtubei.js + BotGuard PO Token (when cookies are configured)
  if (cookieHeader) {
    try {
      await ensureYoutubeJsEvalShim();
      const { Innertube, UniversalCache } = await import('youtubei.js');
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

      type InnertubeInstance = Awaited<ReturnType<(typeof import('youtubei.js'))['Innertube']['create']>>;
      type YtClient = NonNullable<NonNullable<Parameters<InnertubeInstance['getBasicInfo']>[1]>['client']>;
      const clientsToTry: YtClient[] = ['WEB', 'TV'];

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

  // Strategy 3: @distube/ytdl-core fallback (when cookies are configured and not 403-throttled)
  if (candidates.length === 0 && !saw403Sorry && cookieHeader) {
    try {
      const { Ytdl } = await import('@distube/ytdl-core');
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

  // Strategy 4: Free unlimited no-cookie public extractor fallback (ampx / notube)
  if (candidates.length === 0) {
    candidates = buildAmpxCandidates(canonicalUrl);
  }

  // Strategy 5: Optional COBALT_API_URL fallback if configured manually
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
        'YouTube កំពុងរាំងខ្ទប់ការទាញយកបណ្តោះអាសន្ន (Bot Check) — សូមព្យាយាមម្តងទៀតក្នុងពេលបន្តិចទៀត'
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
