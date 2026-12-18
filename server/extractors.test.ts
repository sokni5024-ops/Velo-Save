import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeStatelessTicket,
  encodeStatelessTicket,
  getTicket,
  isTrustedMediaCdnUrl,
} from './extractors.ts';

test('isTrustedMediaCdnUrl accepts HTTPS platform CDN URLs and rejects arbitrary/private hosts', () => {
  assert.equal(isTrustedMediaCdnUrl('https://v26-web.douyinvod.com/video/123'), true);
  assert.equal(isTrustedMediaCdnUrl('https://p3-pc-sign.byteimg.com/img/cover.jpeg'), true);
  assert.equal(isTrustedMediaCdnUrl('https://rr1---sn-abc.googlevideo.com/videoplayback'), true);
  assert.equal(isTrustedMediaCdnUrl('https://s61.notube.net/download.php?token=abc'), true);
  assert.equal(isTrustedMediaCdnUrl('https://amp4.cc/d/job123'), true);
  assert.equal(isTrustedMediaCdnUrl('https://amp3.cc/convert'), true);
  assert.equal(isTrustedMediaCdnUrl('http://127.0.0.1/secret'), false);
  assert.equal(isTrustedMediaCdnUrl('https://evil-attacker.example.com/payload.mp4'), false);
  assert.equal(isTrustedMediaCdnUrl('https://user:pass@v26-web.douyinvod.com/video'), false);
});

test('stateless vs1 tickets round-trip safely across instances and expire past TTL', () => {
  const token = encodeStatelessTicket({
    mediaUrl: 'https://v26-web.douyinvod.com/abc/video.mp4',
    thumbUrl: 'https://p3-sign.douyinpic.com/cover.jpeg',
    headers: { 'User-Agent': 'custom-untrusted', Cookie: 'secret=1' },
    filename: 'VeloSave_ep01_HD.mp4',
    mimeType: 'video/mp4',
    platform: 'douyin',
  });

  assert.ok(token && token.startsWith('vs1.'));
  const decoded = getTicket(token);
  assert.ok(decoded);
  assert.equal(decoded.mediaUrl, 'https://v26-web.douyinvod.com/abc/video.mp4');
  assert.equal(decoded.thumbUrl, 'https://p3-sign.douyinpic.com/cover.jpeg');
  assert.equal(decoded.headers.Cookie, undefined);
  assert.equal(decoded.headers.Referer, 'https://www.douyin.com/');

  const ytLazyToken = encodeStatelessTicket({
    mediaUrl: 'https://s61.notube.net/recover_file.php',
    lazyNotube: {
      srv: '61',
      sourceUrl: 'https://www.youtube.com/watch?v=zM3j9UU5bEI',
      format: 'mp4hd',
      nameMp4: 'video.mp4',
      token: 'tok123',
    },
    thumbUrl: 'https://i.ytimg.com/vi/zM3j9UU5bEI/hqdefault.jpg',
    headers: { 'User-Agent': 'ua' },
    filename: 'VeloSave_yt_HD.mp4',
    mimeType: 'video/mp4',
    platform: 'youtube',
  });
  assert.ok(ytLazyToken && ytLazyToken.startsWith('vs1.'));
  const decodedYt = getTicket(ytLazyToken);
  assert.ok(decodedYt);
  assert.equal(decodedYt.lazyNotube?.srv, '61');
  assert.equal(decodedYt.lazyNotube?.format, 'mp4hd');
  assert.equal(decodedYt.lazyNotube?.token, 'tok123');

  const ampxToken = encodeStatelessTicket({
    mediaUrl: 'https://amp4.cc/convert',
    lazyAmpx: {
      host: 'https://amp4.cc',
      sourceUrl: 'https://www.youtube.com/watch?v=zM3j9UU5bEI',
      mediaType: 'video',
      format: 'mp4',
      quality: '720p',
    },
    thumbUrl: 'https://i.ytimg.com/vi/zM3j9UU5bEI/hqdefault.jpg',
    headers: { 'User-Agent': 'ua' },
    filename: 'VeloSave_yt_720p.mp4',
    mimeType: 'video/mp4',
    platform: 'youtube',
  });
  assert.ok(ampxToken && ampxToken.startsWith('vs1.'));
  const decodedAmpx = getTicket(ampxToken);
  assert.ok(decodedAmpx);
  assert.equal(decodedAmpx.lazyAmpx?.host, 'https://amp4.cc');
  assert.equal(decodedAmpx.lazyAmpx?.quality, '720p');
  assert.equal(decodedAmpx.lazyAmpx?.format, 'mp4');

  const expiredToken = encodeStatelessTicket(
    {
      mediaUrl: 'https://v26-web.douyinvod.com/abc/video.mp4',
      headers: {},
      filename: 'VeloSave_ep01_HD.mp4',
      mimeType: 'video/mp4',
      platform: 'douyin',
    },
    Date.now() - 45 * 60 * 1000
  );
  assert.ok(expiredToken);
  assert.equal(decodeStatelessTicket(expiredToken), null);
});
