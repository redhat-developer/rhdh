// Controlled AOT-vs-JIT HTTP middleware fixture. The production RHDH build
// emits CommonJS, so this fixture intentionally uses CommonJS too.
const variant = process.env.VARIANT || 'express';
const body = '{"status":"ok"}';

if (variant === 'bare-http') {
  require('node:http')
    .createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
    })
    .listen(7100, '0.0.0.0');
} else if (variant === 'bun-serve') {
  Bun.serve({
    port: 7100,
    hostname: '0.0.0.0',
    fetch() {
      return new Response(body, {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
} else {
  const express = require('express');
  const helmet = require('helmet');
  const cors = require('cors');
  const compression = require('compression');
  const stringify = require('safe-stable-stringify');
  const app = express();

  if (variant === 'helmet' || variant === 'all') app.use(helmet());
  if (variant === 'cors' || variant === 'all') app.use(cors());
  if (variant === 'compression' || variant === 'all') app.use(compression());
  if (variant === 'logging' || variant === 'all') {
    app.use((req, res, next) => {
      res.on('finish', () => {
        process.stdout.write(
          stringify({
            level: 'info',
            message: `"${req.method} ${req.url} HTTP/${req.httpVersionMajor}.${req.httpVersionMinor}" ${res.statusCode}`,
            type: 'incomingRequest',
            method: req.method,
            url: req.url,
            status: res.statusCode,
          }) + '\n',
        );
      });
      next();
    });
  }

  app.get('/healthcheck', (req, res) => res.json({ status: 'ok' }));
  app.listen(7100, '0.0.0.0');
}
