import type { Platform } from '../types.ts';

export function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s,]+/gi) ?? [];
  return Array.from(new Set(matches.map((u) => u.trim()).filter(Boolean)));
}

export function detectPlatformPreview(url: string): Platform | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (
      host.includes('youtube.com') ||
      host === 'youtu.be' ||
      host.includes('youtube-nocookie.com')
    ) {
      return 'youtube';
    }
    if (host.includes('facebook.com') || host === 'fb.watch' || host === 'fb.com') {
      return 'facebook';
    }
    if (host.includes('tiktok.com')) {
      return 'tiktok';
    }
    if (host.includes('douyin.com') || host.includes('iesdouyin.com')) {
      return 'douyin';
    }
    return null;
  } catch {
    return null;
  }
}

export function isCollectionOrProfileUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;

    // Douyin profiles, user shares, collections, mixes
    if (host.includes('douyin.com') || host.includes('iesdouyin.com')) {
      if (/\/(?:share\/)?user\/[^/?#]+/i.test(path)) return true;
      if (/\/(?:collection|mix\/detail)\/\d+/i.test(path)) return true;
      if (parsed.searchParams.has('sec_uid') || parsed.searchParams.has('mix_id')) return true;
      return false;
    }

    // TikTok creator profiles (@username without /video/ or /photo/) and playlists
    if (host.includes('tiktok.com')) {
      if (/\/playlist\//i.test(path) || parsed.searchParams.has('mix_id')) return true;
      if (/^\/@[^/?#]+(?:\/)?$/i.test(path)) return true;
      return false;
    }

    // YouTube channels and playlists
    if (host.includes('youtube.com')) {
      if (/^\/playlist\/?$/i.test(path) && parsed.searchParams.has('list')) return true;
      if (
        /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)(?:\/(?:videos|shorts|streams|featured|playlists))?\/?$/i.test(
          path
        )
      ) {
        return true;
      }
      return false;
    }

    // Facebook pages & video tabs (exclude single watch/reel/videos/:id posts)
    if (host.includes('facebook.com') || host === 'fb.com') {
      if (/\/(?:watch|reel|share)\b/i.test(path) || /\/videos\/\d+/i.test(path)) {
        return false;
      }
      if (/^\/[^/]+\/(?:videos|reels)\/?$/i.test(path)) return true;
      if (path === '/profile.php' && parsed.searchParams.has('id') && !parsed.searchParams.has('v')) {
        return true;
      }
      if (
        /^\/[^/]+\/?$/i.test(path) &&
        path !== '/' &&
        !parsed.searchParams.has('v')
      ) {
        return true;
      }
      return false;
    }

    return false;
  } catch {
    return false;
  }
}
