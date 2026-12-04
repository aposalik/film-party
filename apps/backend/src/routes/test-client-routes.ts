import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';

const CLIENT_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../test-client/dist',
);

const ASSETS = {
  'app.js': 'application/javascript; charset=utf-8',
  'app.js.map': 'application/json; charset=utf-8',
  'event-log.js': 'application/javascript; charset=utf-8',
  'event-log.js.map': 'application/json; charset=utf-8',
  'playback.js': 'application/javascript; charset=utf-8',
  'playback.js.map': 'application/json; charset=utf-8',
  'protocol-client.js': 'application/javascript; charset=utf-8',
  'protocol-client.js.map': 'application/json; charset=utf-8',
  'session-link.js': 'application/javascript; charset=utf-8',
  'session-link.js.map': 'application/json; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
} as const;

type AssetName = keyof typeof ASSETS;

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; connect-src 'self' ws: wss:; font-src 'self'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'", 
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const;

function secure(reply: FastifyReply): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
}

function isAssetName(value: string): value is AssetName {
  return Object.hasOwn(ASSETS, value);
}

export const testClientRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', async (_request, reply) => reply.redirect('/test-client'));

  app.get('/test-client', async (_request, reply) => {
    secure(reply);
    reply.type('text/html; charset=utf-8');
    return readFile(resolve(CLIENT_ROOT, 'index.html'));
  });

  app.get<{ Params: { asset: string } }>('/test-client/:asset', async (request, reply) => {
    if (!isAssetName(request.params.asset)) {
      return reply.code(404).send({ code: 'NOT_FOUND' });
    }
    secure(reply);
    reply.type(ASSETS[request.params.asset]);
    return readFile(resolve(CLIENT_ROOT, request.params.asset));
  });
};

export const testClientAssetNames = Object.freeze(Object.keys(ASSETS));
