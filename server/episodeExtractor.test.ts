import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEpisodeNumber, extractSeasonNumber } from './episodeExtractor';

test('extractEpisodeNumber parses Chinese, Khmer, and English episode markers', () => {
  assert.equal(extractEpisodeNumber('第12集｜有两种丧尸'), 12);
  assert.equal(extractEpisodeNumber('រឿងភាគ ភាគទី ០៤'), 4);
  assert.equal(extractEpisodeNumber('Drama EP 07 HD 1080p'), 7);
});

test('extractSeasonNumber does not confuse Chinese episode markers with season numbers', () => {
  assert.equal(extractSeasonNumber('第12集｜有两种丧尸').seasonNumber, 1);
  assert.equal(extractSeasonNumber('【执念尸】第二季终20分钟').seasonNumber, 2);
  assert.equal(extractSeasonNumber('Season 3 EP 01').seasonNumber, 3);
  assert.equal(extractSeasonNumber('S02E05').seasonNumber, 2);
});
