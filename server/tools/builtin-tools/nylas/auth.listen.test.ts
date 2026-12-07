// Express 5 `app.listen` hands a bind error to the listen callback. The OAuth
// callback server must treat that as "port taken" and move to the next port,
// never as a successful bind.
import { afterAll, expect, test } from 'bun:test';
import net from 'node:net';
import type { Server } from 'node:http';

process.env.NYLAS_CLIENT_ID = 'test-client-id';
const { startNylasOAuth } = await import('./auth');

const blocker = net.createServer();
let started: Server | undefined;

afterAll(async () => {
  started?.close();
  await new Promise<void>((resolve) => blocker.close(() => resolve()));
});

test('a taken callback port is skipped instead of reported as bound', async () => {
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(28000, resolve);
  });
  const result = await startNylasOAuth();
  started = result.httpServer as Server;
  const port = Number(new URL(result.redirectUri).port);
  expect(port).not.toBe(28000);
  expect(started.listening).toBe(true);
  expect((started.address() as net.AddressInfo).port).toBe(port);
});
