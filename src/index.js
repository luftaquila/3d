import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import fastifyRateLimit from '@fastify/rate-limit';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { openDatabase } from './db.js';
import { registerAuth } from './auth.js';
import publicRoutes from './routes/public.js';
import quoteRoutes from './routes/quote.js';
import adminRoutes from './routes/admin.js';
import cameraRoutes from './routes/camera.js';
import { startSliceDispatcher } from './slicer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');
const indexTemplate = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');

function renderIndex() {
  const db = openDatabase();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('home_html');
  const homeHtml = row?.value ?? '';
  const section = homeHtml
    ? `<section class="panel"><div class="announcement-body">${homeHtml}</div></section>`
    : '';
  return indexTemplate.replace('<!--HOME_HTML-->', section);
}

async function build() {
  const app = Fastify({
    logger: {
      level: config.isProd ? 'info' : 'debug',
      redact: ['req.headers.cookie', 'req.headers.authorization', 'headers.cookie'],
      serializers: {
        req(req) {
          let url = req.url;
          if (typeof url === 'string' && url.startsWith('/camera/')) {
            const q = url.indexOf('?');
            if (q !== -1) url = `${url.slice(0, q)}?[redacted]`;
          }
          return {
            method: req.method,
            url,
            host: req.host || req.headers?.host,
            remoteAddress: req.ip,
            remotePort: req.socket?.remotePort,
          };
        },
      },
    },
    // Trust only the k3s pod network (10.42.0.0/16, where traefik runs) and
    // loopback. Anything else cannot forge X-Forwarded-For to bypass
    // rate-limit or poison req.ip.
    trustProxy: ['10.42.0.0/16', '127.0.0.1', '::1'],
    bodyLimit: 2 * 1024 * 1024,
  });

  openDatabase();

  // logout is submitted as form POST without JSON body; accept any
  // content-type as empty so fastify doesn't reply 415.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, _body, done) => {
    done(null, {});
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!reply.getHeader('content-security-policy')) {
      reply.header(
        'content-security-policy',
        [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net https://*.naver.com https://*.pstatic.net https://www.googletagmanager.com",
          "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
          "img-src 'self' data: blob: https://*.pstatic.net https://*.map.naver.net https://*.naver.com https://*.google-analytics.com https://*.googletagmanager.com",
          "connect-src 'self' https://cdn.jsdelivr.net https://*.naver.com https://*.pstatic.net https://*.navercorp.com https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com",
          "font-src 'self' https://fonts.gstatic.com",
          "media-src 'self' blob:",
          "worker-src 'self' blob:",
          "frame-ancestors 'self'",
          "object-src 'none'",
          "base-uri 'self'",
        ].join('; '),
      );
    }
    return payload;
  });

  await app.register(fastifyRateLimit, {
    global: false,
    max: 120,
    timeWindow: '1 minute',
  });

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: config.limits.fileSizeBytes,
      // each STL upload carries an accompanying thumb PNG part, so the
      // multipart-level cap must allow 2 file parts per quote file.
      files: config.limits.maxFilesPerQuote * 2,
      fields: 100,
    },
  });

  await registerAuth(app);

  await app.register(publicRoutes);
  await app.register(quoteRoutes);
  await app.register(adminRoutes);
  await app.register(cameraRoutes);

  app.get('/', async (req, reply) => {
    reply.type('text/html; charset=utf-8');
    return renderIndex();
  });

  await app.register(fastifyStatic, {
    root: publicDir,
    prefix: '/',
    index: false,
    wildcard: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.wasm')) {
        res.setHeader('content-type', 'application/wasm');
      }
    },
  });

  // Paths the client router draws (public/js/app.js route()). Any other path still gets
  // the page, which shows its own 404, but with a 404 status so crawlers do not index
  // every unknown URL as a copy of the home page.
  const clientRoute = /^\/(quote|live|my|admin)/;

  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/uploads/') && !req.url.startsWith('/thumbs/') && !req.url.startsWith('/camera/')) {
      reply.type('text/html; charset=utf-8');
      if (!clientRoute.test(req.url)) reply.code(404);
      return renderIndex();
    }
    return reply.code(404).send({ error: 'not found' });
  });

  return app;
}

build()
  .then(async (app) => {
    const addr = await app.listen({ port: config.port, host: '0.0.0.0' });
    console.log(`[3d] listening on ${addr}`);
    startSliceDispatcher(app.log);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
