import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { resolveChromiumLaunchConfig } from './chromiumLaunch.ts';

test('prefers PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH when present on disk', () => {
  const customBin = '/custom/bin/chrome';
  const cfg = resolveChromiumLaunchConfig({
    env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: customBin },
    existsSync: (p) => p === customBin,
    readdirSync: () => [],
    playwrightDefaultPath: () => '/missing/default/chrome',
  });

  assert.equal(cfg.executablePath, customBin);
  assert.ok(cfg.args.includes('--headless=new'));
  assert.ok(cfg.args.includes('--no-sandbox'));
});

test('resolves container chrome-headless-shell without --headless=new', () => {
  const shellBin = '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';
  const cfg = resolveChromiumLaunchConfig({
    env: { PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright' },
    existsSync: (p) => p === '/ms-playwright' || p === shellBin,
    readdirSync: () => ['chromium_headless_shell-1247'],
    playwrightDefaultPath: () => '/ms-playwright/chromium-1260/chrome-linux64/chrome',
  });

  assert.equal(cfg.executablePath, shellBin);
  assert.ok(!cfg.args.includes('--headless=new'));
  assert.ok(cfg.args.includes('--no-sandbox'));
});

test('picks newest versioned chromium directory when symlink is absent', () => {
  const bin1260 = '/cache/chromium-1260/chrome-linux64/chrome';
  const bin1200 = '/cache/chromium-1200/chrome-linux64/chrome';
  const cfg = resolveChromiumLaunchConfig({
    env: { PLAYWRIGHT_BROWSERS_PATH: '/cache' },
    existsSync: (p) => p === '/cache' || p === bin1260 || p === bin1200,
    readdirSync: (dir) => (dir === '/cache' ? ['chromium-1200', 'chromium-1260'] : []),
    playwrightDefaultPath: () => undefined,
  });

  assert.equal(cfg.executablePath, bin1260);
  assert.ok(cfg.args.includes('--headless=new'));
});

test('returns undefined executablePath when no candidate exists', () => {
  const cfg = resolveChromiumLaunchConfig({
    env: {},
    existsSync: () => false,
    readdirSync: () => [],
    playwrightDefaultPath: () => undefined,
  });

  assert.equal(cfg.executablePath, undefined);
});

test('detects pre-installed headless chromium in current environment', () => {
  const cfg = resolveChromiumLaunchConfig();
  assert.ok(cfg.executablePath, 'Expected a Chromium executable path in container');
  assert.equal(fs.existsSync(cfg.executablePath), true);
});
