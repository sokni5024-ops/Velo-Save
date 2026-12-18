import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPlatformPreview,
  extractUrlsFromText,
  isCollectionOrProfileUrl,
} from './urlDetection';

test('extractUrlsFromText deduplicates and splits lines', () => {
  const urls = extractUrlsFromText(
    'https://m.douyin.com/share/user/abc\nhttps://m.douyin.com/share/user/abc https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  );
  assert.deepEqual(urls, [
    'https://m.douyin.com/share/user/abc',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  ]);
});

test('detectPlatformPreview identifies all 4 supported platforms', () => {
  assert.equal(detectPlatformPreview('https://m.douyin.com/share/user/MS4w'), 'douyin');
  assert.equal(detectPlatformPreview('https://www.tiktok.com/@creator'), 'tiktok');
  assert.equal(detectPlatformPreview('https://youtu.be/abc12345678'), 'youtube');
  assert.equal(detectPlatformPreview('https://fb.watch/xyz/'), 'facebook');
  assert.equal(detectPlatformPreview('https://example.com/file.mp4'), null);
});

test('isCollectionOrProfileUrl detects Douyin profiles and collections vs single videos', () => {
  assert.equal(
    isCollectionOrProfileUrl(
      'https://m.douyin.com/share/user/MS4wLjABAAAAu9lo5AghAJlabugWenqFsu7gGDAX6KquUfqe8MQWmJGpOa51RzDGQ6iKdhOmEe0_'
    ),
    true
  );
  assert.equal(isCollectionOrProfileUrl('https://www.douyin.com/user/MS4wLjABAAAAabc'), true);
  assert.equal(
    isCollectionOrProfileUrl('https://www.iesdouyin.com/share/user/MS4wLjABAAAAabc'),
    true
  );
  assert.equal(
    isCollectionOrProfileUrl('https://www.douyin.com/collection/7123456789012345678'),
    true
  );
  assert.equal(
    isCollectionOrProfileUrl('https://www.douyin.com/video/7584910234567890123'),
    false
  );
});

test('isCollectionOrProfileUrl detects TikTok, YouTube, and Facebook profiles vs single videos', () => {
  assert.equal(isCollectionOrProfileUrl('https://www.tiktok.com/@drama_kh'), true);
  assert.equal(
    isCollectionOrProfileUrl('https://www.tiktok.com/@drama_kh/video/7400123456789012345'),
    false
  );
  assert.equal(isCollectionOrProfileUrl('https://www.youtube.com/@mkbhd/videos'), true);
  assert.equal(
    isCollectionOrProfileUrl('https://www.youtube.com/playlist?list=PL1234567890'),
    true
  );
  assert.equal(
    isCollectionOrProfileUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    false
  );
  assert.equal(isCollectionOrProfileUrl('https://www.facebook.com/SomePage/videos'), true);
  assert.equal(isCollectionOrProfileUrl('https://www.facebook.com/watch/?v=1234567890'), false);
});
