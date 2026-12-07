// server/index.ts (the development/standalone entry) starts listening when it
// is imported, so this checks its source: the JSON error handler must be the
// last middleware, after every route, so that Express 5's forwarded async
// rejections never reach the default final handler (which writes stack traces).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('server/index.ts mounts jsonErrorHandler after its last route', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const handler = source.indexOf('app.use(jsonErrorHandler);');
  expect(handler).toBeGreaterThan(0);
  const registrations = [...source.matchAll(/\bapp\.(?:get|post|put|patch|delete|all|use)\(/g)].map((match) => match.index ?? 0);
  expect(Math.max(...registrations)).toBe(handler);
});
