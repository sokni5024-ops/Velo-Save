import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';

export interface ChromiumLaunchConfig {
  executablePath?: string;
  args: string[];
}

export interface ChromiumResolverDeps {
  env?: Record<string, string | undefined>;
  existsSync?: (targetPath: string) => boolean;
  readdirSync?: (dirPath: string) => string[];
  playwrightDefaultPath?: () => string | undefined;
}

const BASE_LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
];

function isHeadlessShellBinary(executablePath?: string): boolean {
  if (!executablePath) return false;
  return path.basename(executablePath).includes('chrome-headless-shell');
}

function findPlaywrightCachedExecutables(
  rootDir: string,
  existsSync: (targetPath: string) => boolean,
  readdirSync: (dirPath: string) => string[]
): string[] {
  const found: string[] = [];
  if (!existsSync(rootDir)) return found;

  const directCandidates = [
    path.join(rootDir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    path.join(rootDir, 'chrome-linux64', 'chrome'),
  ];
  for (const candidate of directCandidates) {
    if (existsSync(candidate)) found.push(candidate);
  }

  let entries: string[] = [];
  try {
    entries = readdirSync(rootDir);
  } catch {
    return found;
  }

  // Prefer newer revision numbers first
  const sortedEntries = [...entries].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

  for (const entry of sortedEntries) {
    if (entry.startsWith('chromium_headless_shell-')) {
      const bin = path.join(rootDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (existsSync(bin)) found.push(bin);
    } else if (entry.startsWith('chromium-')) {
      const linux64 = path.join(rootDir, entry, 'chrome-linux64', 'chrome');
      const linux = path.join(rootDir, entry, 'chrome-linux', 'chrome');
      if (existsSync(linux64)) found.push(linux64);
      if (existsSync(linux)) found.push(linux);
    }
  }

  return found;
}

export function resolveChromiumLaunchConfig(deps: ChromiumResolverDeps = {}): ChromiumLaunchConfig {
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readdirSync = deps.readdirSync ?? ((dir) => fs.readdirSync(dir));
  const playwrightDefaultPath =
    deps.playwrightDefaultPath ??
    (() => {
      try {
        return chromium.executablePath();
      } catch {
        return undefined;
      }
    });

  const candidates: string[] = [];

  const envExecutable = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envExecutable) {
    candidates.push(envExecutable);
  }

  const defaultFromPlaywright = playwrightDefaultPath();
  if (defaultFromPlaywright) {
    candidates.push(defaultFromPlaywright);
  }

  const browserRoots = Array.from(
    new Set(
      [
        env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
        '/ms-playwright',
        env.HOME ? path.join(env.HOME, '.cache', 'ms-playwright') : undefined,
        '/home/appuser/.cache/ms-playwright',
      ].filter((p): p is string => Boolean(p))
    )
  );

  for (const rootDir of browserRoots) {
    candidates.push(...findPlaywrightCachedExecutables(rootDir, existsSync, readdirSync));
  }

  candidates.push(
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/chrome'
  );

  const executablePath = candidates.find((candidate) => {
    try {
      return existsSync(candidate);
    } catch {
      return false;
    }
  });

  const args = [...BASE_LAUNCH_ARGS];
  if (executablePath && !isHeadlessShellBinary(executablePath)) {
    args.push('--headless=new');
  }

  return {
    executablePath,
    args,
  };
}

export async function launchHeadlessChromium(): Promise<Browser> {
  const config = resolveChromiumLaunchConfig();
  return chromium.launch({
    headless: true,
    ...(config.executablePath ? { executablePath: config.executablePath } : {}),
    args: config.args,
  });
}
