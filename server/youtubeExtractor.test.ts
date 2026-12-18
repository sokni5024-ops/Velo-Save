import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  buildAmpxCandidates,
  classifyYoutubeFailure,
  extractYoutubeId,
  parseYoutubeCookiesEnv,
  selectYoutubeCandidates,
  solveAltchaChallenge,
} from './youtubeExtractor.ts';

test('extractYoutubeId parses youtu.be, watch, shorts, live, and embed URLs', () => {
  assert.equal(
    extractYoutubeId('https://youtu.be/zM3j9UU5bEI?si=el0rL-tgRRyAdsrA'),
    'zM3j9UU5bEI'
  );
  assert.equal(
    extractYoutubeId('https://www.youtube.com/watch?v=zM3j9UU5bEI&list=PL123'),
    'zM3j9UU5bEI'
  );
  assert.equal(
    extractYoutubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'),
    'dQw4w9WgXcQ'
  );
  assert.equal(
    extractYoutubeId('https://www.youtube.com/live/dQw4w9WgXcQ?feature=share'),
    'dQw4w9WgXcQ'
  );
  assert.equal(extractYoutubeId('https://www.youtube.com/@GalaxyNavatra'), null);
});

test('parseYoutubeCookiesEnv supports raw Cookie headers and Netscape cookies.txt format', () => {
  assert.equal(parseYoutubeCookiesEnv(''), undefined);
  assert.equal(
    parseYoutubeCookiesEnv('VISITOR_INFO1_LIVE=abc; SID=xyz'),
    'VISITOR_INFO1_LIVE=abc; SID=xyz'
  );

  const netscape = [
    '# Netscape HTTP Cookie File',
    '.youtube.com\tTRUE\t/\tTRUE\t1800000000\tVISITOR_INFO1_LIVE\tabc123',
    '.google.com\tTRUE\t/\tTRUE\t1800000000\tSID\tsid456',
    '.example.com\tTRUE\t/\tFALSE\t1800000000\tOTHER\tignored',
  ].join('\n');

  assert.equal(
    parseYoutubeCookiesEnv(netscape),
    'VISITOR_INFO1_LIVE=abc123; SID=sid456'
  );
});

test('classifyYoutubeFailure distinguishes datacenter bot check from private/unavailable errors', () => {
  assert.equal(
    classifyYoutubeFailure(['WEB:LOGIN_REQUIRED:Sign in to confirm you’re not a bot']),
    'bot_check'
  );
  assert.equal(classifyYoutubeFailure(['ANDROID_20:403']), 'bot_check');
  assert.equal(classifyYoutubeFailure(['WEB:UNPLAYABLE:This video is private']), 'unavailable');
  assert.equal(classifyYoutubeFailure(['network timeout']), 'unknown');
});

test('selectYoutubeCandidates pairs adaptive 1080p avc1 video with best non-dubbed audio when ffmpeg is available', () => {
  const result = selectYoutubeCandidates({
    hasFfmpeg: true,
    muxedFormats: [
      {
        url: 'https://rr1.googlevideo.com/muxed360',
        mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        qualityLabel: '360p',
        height: 360,
        contentLength: 10 * 1024 * 1024,
        hasVideo: true,
        hasAudio: true,
      },
    ],
    adaptiveFormats: [
      {
        url: 'https://rr1.googlevideo.com/vp9_1080',
        mimeType: 'video/mp4; codecs="vp09.00.40.08"',
        qualityLabel: '1080p',
        height: 1080,
        bitrate: 3_000_000,
        contentLength: 50 * 1024 * 1024,
        hasVideo: true,
        hasAudio: false,
      },
      {
        url: 'https://rr1.googlevideo.com/avc1_1080',
        mimeType: 'video/mp4; codecs="avc1.640028"',
        qualityLabel: '1080p',
        height: 1080,
        bitrate: 2_500_000,
        contentLength: 40 * 1024 * 1024,
        hasVideo: true,
        hasAudio: false,
      },
      {
        url: 'https://rr1.googlevideo.com/audio_dubbed',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 192_000,
        contentLength: 4 * 1024 * 1024,
        hasVideo: false,
        hasAudio: true,
        isAutoDubbed: true,
      },
      {
        url: 'https://rr1.googlevideo.com/audio_orig',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 128_000,
        contentLength: 3 * 1024 * 1024,
        hasVideo: false,
        hasAudio: true,
      },
    ],
  });

  assert.equal(result.length, 3);
  assert.equal(result[0].quality, '1080p');
  assert.equal(result[0].mediaUrl, 'https://rr1.googlevideo.com/avc1_1080');
  assert.equal(result[0].audioUrl, 'https://rr1.googlevideo.com/audio_orig');
  assert.equal(result[1].quality, '360p');
  assert.equal(result[1].audioUrl, undefined);
  assert.equal(result[2].quality, 'audio');
  assert.equal(result[2].ext, 'm4a');
});

test('selectYoutubeCandidates handles adaptive-only streams without ffmpeg cleanly', () => {
  const result = selectYoutubeCandidates({
    hasFfmpeg: false,
    muxedFormats: [],
    adaptiveFormats: [
      {
        url: 'https://rr1.googlevideo.com/avc1_720',
        mimeType: 'video/mp4; codecs="avc1.4d401f"',
        qualityLabel: '720p',
        height: 720,
        bitrate: 1_500_000,
        hasVideo: true,
        hasAudio: false,
      },
      {
        url: 'https://rr1.googlevideo.com/audio_orig',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 128_000,
        hasVideo: false,
        hasAudio: true,
      },
    ],
  });

  assert.equal(result.length, 2);
  assert.equal(result[0].quality, '720p_video');
  assert.equal(result[0].audioUrl, undefined);
  assert.equal(result[1].quality, 'audio');
  assert.equal(result[1].mediaUrl, 'https://rr1.googlevideo.com/audio_orig');
});

test('solveAltchaChallenge solves SHA-256 PoW payload and buildAmpxCandidates exposes HD, SD, audio', async () => {
  const salt = 'test-salt-';
  const expectedNumber = 421;
  const challenge = crypto.createHash('sha256').update(`${salt}${expectedNumber}`).digest('hex');

  const encoded = await solveAltchaChallenge({
    algorithm: 'SHA-256',
    challenge,
    maxNumber: 1000,
    salt,
    signature: 'sig123',
  });
  const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as {
    number: number;
    challenge: string;
    salt: string;
    signature: string;
  };
  assert.equal(decoded.number, expectedNumber);
  assert.equal(decoded.challenge, challenge);
  assert.equal(decoded.salt, salt);
  assert.equal(decoded.signature, 'sig123');

  const ampx = buildAmpxCandidates('https://www.youtube.com/watch?v=zM3j9UU5bEI');
  assert.equal(ampx.length, 3);
  assert.equal(ampx[0].quality, 'HD');
  assert.equal(ampx[0].lazyAmpx?.host, 'https://amp4.cc');
  assert.equal(ampx[0].lazyAmpx?.quality, '720p');
  assert.equal(ampx[1].quality, 'SD');
  assert.equal(ampx[1].lazyAmpx?.quality, '480p');
  assert.equal(ampx[2].quality, 'audio');
  assert.equal(ampx[2].lazyAmpx?.host, 'https://amp3.cc');
});
