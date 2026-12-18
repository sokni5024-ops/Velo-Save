import dns from 'node:dns/promises';
import net from 'node:net';
import type { Platform } from '../src/types.ts';

export const SITE_BRAND = 'VeloSave';

const PLATFORM_HOSTS: Record<Platform, readonly string[]> = {
  youtube: [
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'youtube-nocookie.com',
    'www.youtube-nocookie.com',
  ],
  facebook: [
    'facebook.com',
    'www.facebook.com',
    'm.facebook.com',
    'web.facebook.com',
    'fb.watch',
    'fb.com',
    'www.fb.com',
    'l.facebook.com',
  ],
  tiktok: [
    'tiktok.com',
    'www.tiktok.com',
    'm.tiktok.com',
    'vt.tiktok.com',
    'vm.tiktok.com',
    't.tiktok.com',
  ],
  douyin: [
    'douyin.com',
    'www.douyin.com',
    'v.douyin.com',
    'm.douyin.com',
    'jingxuan.douyin.com',
    'www.jingxuan.douyin.com',
    'so.douyin.com',
    'iesdouyin.com',
    'www.iesdouyin.com',
  ],
};

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (net.isIPv4(normalized)) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice(7);
      if (net.isIPv4(mapped)) {
        return isPrivateOrReservedIpv4(mapped);
      }
    }
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // fc00::/7 ULA
    if (normalized.startsWith('fe80:')) return true; // fe80::/10 link-local
    if (normalized.startsWith('ff')) return true; // multicast
    return false;
  }
  return true;
}

export function detectAndValidateUserUrl(rawInput: string): {
  valid: boolean;
  url?: string;
  platform?: Platform;
  error?: string;
} {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { valid: false, error: 'តំណភ្ជាប់មិនត្រឹមត្រូវ ឬវែងពេក' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'ទម្រង់ URL មិនត្រឹមត្រូវទេ' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'អនុញ្ញាតតែតំណភ្ជាប់ HTTP/HTTPS ប៉ុណ្ណោះ' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'តំណភ្ជាប់មិនត្រឹមត្រូវ' };
  }

  const host = parsed.hostname.toLowerCase();
  if (net.isIP(host) || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { valid: false, error: 'មិនអនុញ្ញាតតំណភ្ជាប់ IP ឬបណ្តាញផ្ទៃក្នុងទេ' };
  }

  for (const [platform, hosts] of Object.entries(PLATFORM_HOSTS) as [Platform, readonly string[]][]) {
    if (hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
      return {
        valid: true,
        url: parsed.toString(),
        platform,
      };
    }
  }

  return {
    valid: false,
    error: 'គាំទ្រតែតំណភ្ជាប់ YouTube, Facebook, TikTok និង Douyin ប៉ុណ្ណោះ',
  };
}

export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Blocked protocol');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error('Blocked host');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Blocked IP address');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('DNS resolution failed');
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Blocked resolved private IP');
    }
  }

  return parsed;
}

export async function safeFetch(
  initialUrl: string,
  options: {
    method?: 'GET' | 'POST' | 'HEAD';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    maxRedirects?: number;
  } = {}
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? 6;
  const timeoutMs = options.timeoutMs ?? 20000;
  let currentUrl = initialUrl;
  let method = options.method ?? 'GET';
  let body = options.body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertPublicUrl(currentUrl);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(currentUrl, {
        method,
        headers: options.headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          return { response, finalUrl: currentUrl };
        }
        // Drain redirect body so socket doesn't leak
        await response.body?.cancel().catch(() => {});
        const nextUrl = new URL(location, currentUrl).toString();
        if (response.status === 301 || response.status === 302 || response.status === 303) {
          method = 'GET';
          body = undefined;
        }
        currentUrl = nextUrl;
        continue;
      }

      return { response, finalUrl: currentUrl };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Too many redirects');
}

export function sanitizeFilename(raw: string): string {
  const ascii = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '');
  return ascii || 'video';
}

export interface RenameOptions {
  brandPrefix?: string;
  includeTitle?: boolean;
}

export function sanitizeBrandPrefix(raw?: string): string {
  if (!raw || typeof raw !== 'string') return SITE_BRAND;
  const cleaned = sanitizeFilename(raw).replace(/\./g, '').slice(0, 24);
  return cleaned || SITE_BRAND;
}

export function buildBrandedFilename(
  _platform: Platform,
  title: string,
  ext = 'mp4',
  quality?: string,
  options?: RenameOptions
): string {
  const prefix = sanitizeBrandPrefix(options?.brandPrefix);
  const includeTitle = options?.includeTitle !== false;
  const cleanTitle = includeTitle ? sanitizeFilename(title).slice(0, 30) : '';
  const shortStamp = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const shortCode = Math.random().toString(36).slice(2, 6);
  const titlePart = cleanTitle ? `_${cleanTitle}` : '';
  const qualityPart = quality ? `_${sanitizeFilename(quality)}` : '';
  const safeExt = sanitizeFilename(ext).slice(0, 8) || 'mp4';
  return `${prefix}${titlePart}${qualityPart}_${shortStamp}_${shortCode}.${safeExt}`;
}
