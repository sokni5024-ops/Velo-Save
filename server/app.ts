import express from 'express';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { resolveChromiumLaunchConfig } from './chromiumLaunch.ts';
import { extractSeriesEpisodes } from './episodeExtractor.ts';
import { getTicket, resolveSingleVideo } from './extractors.ts';
import {
  assertPublicUrl,
  detectAndValidateUserUrl,
  safeFetch,
  sanitizeFilename,
} from './security.ts';
import { resolveAmpxLazyDownload, resolveNotubeLazyDownload } from './youtubeExtractor.ts';

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;

  async function next(): Promise<void> {
    while (index < items.length) {
      const current = index;
      index += 1;
      results[current] = await worker(items[current]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    const chromiumConfig = resolveChromiumLaunchConfig();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      chromiumAvailable: true,
      localChromium: Boolean(chromiumConfig.executablePath),
      serverlessChromium: true,
    });
  });

  app.post('/api/resolve', async (req, res) => {
    try {
      const body = req.body as {
        urls?: unknown;
        brandPrefix?: unknown;
        includeTitle?: unknown;
      };
      if (!Array.isArray(body?.urls)) {
        res.status(400).json({ error: 'សូមបញ្ចូលបញ្ជីតំណភ្ជាប់វីដេអូជាទម្រង់ត្រឹមត្រូវ' });
        return;
      }

      const cleanedUrls = Array.from(
        new Set(
          body.urls
            .filter((u): u is string => typeof u === 'string')
            .map((u) => u.trim())
            .filter(Boolean)
        )
      );

      if (cleanedUrls.length === 0) {
        res.status(400).json({ error: 'សូមបញ្ចូលតំណភ្ជាប់វីដេអូយ៉ាងតិចមួយ' });
        return;
      }

      const renameOptions = {
        brandPrefix: typeof body.brandPrefix === 'string' ? body.brandPrefix : undefined,
        includeTitle: typeof body.includeTitle === 'boolean' ? body.includeTitle : true,
      };

      const items = await runWithConcurrency(cleanedUrls, 6, (u) =>
        resolveSingleVideo(u, renameOptions)
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ items });
    } catch {
      res.status(500).json({ error: 'មានបញ្ហាបច្ចេកទេស សូមព្យាយាមម្តងទៀត' });
    }
  });

  app.post('/api/episodes', async (req, res) => {
    try {
      const body = req.body as { url?: unknown };
      if (typeof body?.url !== 'string' || !body.url.trim()) {
        res.status(400).json({ error: 'សូមបិទភ្ជាប់តំណភ្ជាប់រឿង ឬ Playlist ជាមុនសិន' });
        return;
      }

      const validation = detectAndValidateUserUrl(body.url);
      if (!validation.valid || !validation.url || !validation.platform) {
        res.status(400).json({ error: validation.error || 'តំណភ្ជាប់មិនត្រឹមត្រូវទេ' });
        return;
      }

      const data = await extractSeriesEpisodes(validation.url, validation.platform);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'មិនអាចទាញយកបញ្ជីភាគពីតំណភ្ជាប់នេះបានទេ សូមព្យាយាមម្តងទៀត';
      res.status(422).json({ error: message });
    }
  });

  app.get('/api/download', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    const ticket = getTicket(id);

    if (!ticket) {
      res.status(404).json({ error: 'តំណទាញយកបានផុតកំណត់ សូមវិភាគតំណភ្ជាប់ម្តងទៀត' });
      return;
    }

    try {
      if (ticket.lazyAmpx) {
        const ampxHost = ticket.lazyAmpx.host;
        const resolvedUrl = await resolveAmpxLazyDownload(ticket.lazyAmpx);
        ticket.mediaUrl = resolvedUrl;
        ticket.headers = {
          ...ticket.headers,
          Referer: `${ampxHost}/`,
        };
        ticket.lazyAmpx = undefined;
      } else if (ticket.lazyNotube) {
        const resolvedUrl = await resolveNotubeLazyDownload(ticket.lazyNotube);
        ticket.mediaUrl = resolvedUrl;
        ticket.lazyNotube = undefined;
      }

      await assertPublicUrl(ticket.mediaUrl);
      if (ticket.audioUrl) {
        await assertPublicUrl(ticket.audioUrl);
        const safeName = sanitizeFilename(ticket.filename) || 'VeloSave_video.mp4';
        const headerLines = Object.entries(ticket.headers)
          .map(([k, v]) => `${k.replace(/[\r\n:]/g, '')}: ${v.replace(/[\r\n]/g, '')}`)
          .join('\r\n');
        const ffmpegHeadersArg = headerLines ? `${headerLines}\r\n` : '';

        const args: string[] = ['-hide_banner', '-loglevel', 'error'];
        if (ffmpegHeadersArg) args.push('-headers', ffmpegHeadersArg);
        args.push('-i', ticket.mediaUrl);
        if (ffmpegHeadersArg) args.push('-headers', ffmpegHeadersArg);
        args.push(
          '-i',
          ticket.audioUrl,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c',
          'copy',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          '-f',
          'mp4',
          'pipe:1'
        );

        const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let headersSent = false;

        res.on('close', () => {
          if (!ff.killed) ff.kill('SIGKILL');
        });

        ff.stdout.once('data', (firstChunk: Buffer) => {
          headersSent = true;
          res.status(200);
          res.setHeader('Content-Type', ticket.mimeType || 'video/mp4');
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
          );
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.write(firstChunk);
          ff.stdout.pipe(res);
        });

        ff.on('error', () => {
          if (!headersSent && !res.headersSent) {
            res.status(502).json({ error: 'មិនអាចបញ្ចូលសំឡេង និងវីដេអូបានទេ' });
          } else {
            res.end();
          }
        });

        ff.on('close', (code) => {
          if (!headersSent && !res.headersSent && code !== 0) {
            res.status(502).json({ error: 'មិនអាចទាញយកឯកសារពីប្រភពបានទេ' });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
        return;
      }

      const upstreamHeaders: Record<string, string> = {
        ...ticket.headers,
      };
      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/.test(rangeHeader)) {
        upstreamHeaders.Range = rangeHeader;
      }

      const { response } = await safeFetch(ticket.mediaUrl, {
        method: 'GET',
        headers: upstreamHeaders,
        timeoutMs: 120000,
      });

      if (!response.ok && response.status !== 206) {
        res.status(502).json({ error: 'មិនអាចទាញយកឯកសារពីប្រភពបានទេ' });
        return;
      }

      const safeName = sanitizeFilename(ticket.filename) || 'VeloSave_video.mp4';
      const contentType = response.headers.get('content-type') || ticket.mimeType || 'video/mp4';
      const contentLength = response.headers.get('content-length');
      const contentRange = response.headers.get('content-range');
      const acceptRanges = response.headers.get('accept-ranges');

      res.status(response.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
      );
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (contentRange) res.setHeader('Content-Range', contentRange);
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);

      if (!response.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>);
      res.on('close', () => {
        nodeStream.destroy();
      });
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ error: 'ការទាញយកត្រូវបានផ្អាក ឬប្រភពមិនឆ្លើយតប' });
      }
    }
  });

  app.get('/api/thumb', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    const ticket = getTicket(id);
    if (!ticket || !ticket.thumbUrl) {
      res.status(404).end();
      return;
    }

    try {
      await assertPublicUrl(ticket.thumbUrl);
      const { response } = await safeFetch(ticket.thumbUrl, {
        method: 'GET',
        headers: {
          'User-Agent': ticket.headers['User-Agent'] || 'Mozilla/5.0',
          ...(ticket.headers.Referer ? { Referer: ticket.headers.Referer } : {}),
        },
        timeoutMs: 10000,
      });

      if (!response.ok || !response.body) {
        res.status(404).end();
        return;
      }

      const ct = response.headers.get('content-type') || 'image/jpeg';
      if (!ct.startsWith('image/')) {
        res.status(403).end();
        return;
      }

      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'private, max-age=600');
      const nodeStream = Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>);
      nodeStream.on('error', () => res.end());
      nodeStream.pipe(res);
    } catch {
      res.status(404).end();
    }
  });

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'រកមិនឃើញ API Endpoint នេះទេ' });
  });

  return app;
}
