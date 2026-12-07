// Express 5 helpers that keep the request behaviour the server had under
// Express 4. Each one exists because of a specific Express 5 / router 2 /
// body-parser 2 / send 1 change; see the PR that introduced them.
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import type { Application, ErrorRequestHandler, RequestHandler, Response } from 'express';

/**
 * Express 5 parses query strings with node:querystring ("simple") by
 * default; Express 4 used qs ("extended"), which turns `a[]=1` into an array
 * and `a[b]=c` into an object. Route validation relies on those shapes (a
 * `before[]=x` cursor must be refused as "not one string", not ignored), so
 * every app keeps the Express 4 parser.
 */
export function useExpress4QueryParser<T extends Application>(app: T): T {
  app.set('query parser', 'extended');
  return app;
}

/**
 * Tail of a `{*name}` wildcard route as one string.
 *
 * Express 4 `/*` and `/:name(*)` gave the whole tail as one string, decoded
 * once. path-to-regexp 8 gives the tail as an array of segments, each decoded
 * once (an encoded `%2F` stays inside its segment), or `undefined` when the
 * optional tail is empty. Joining with "/" reproduces the Express 4 string
 * exactly; nothing is decoded a second time here.
 */
export function wildcardTail(value: string[] | undefined): string {
  return value === undefined ? '' : value.join('/');
}

/** Route parameters of a `{*path}` wildcard route. */
export type WildcardParams = { path?: string[] };

/**
 * body-parser 1 set `req.body = {}` for every request passing through
 * `express.json()`; body-parser 2 leaves it `undefined` when no JSON body was
 * parsed. Mounted directly after the global JSON parser, this restores the
 * object that the route handlers read without a guard.
 */
export const defaultEmptyBody: RequestHandler = (req, _res, next) => {
  if (req.body === undefined) req.body = {};
  next();
};

/** True when any segment of a relative path is a dot-file or dot-directory. */
export function hasDotSegment(relativePath: string): boolean {
  return relativePath.split(/[\\/]/).some((segment) => segment.startsWith('.'));
}

/**
 * `res.sendFile` for a file below a resolved root directory. The file is sent
 * by its path relative to `root` with `dotfiles: 'deny'`: the root itself may
 * live below a dot-directory (an asset root under `~/.cache`, which send 1
 * would otherwise refuse for an absolute path), while any dot-segment below
 * the root is refused. Callers check `hasDotSegment` first so that they can
 * answer with their own not-found response; the send option is a backstop.
 */
export function sendFileUnderRoot(
  res: Response,
  root: string,
  filePath: string,
  callback?: (error?: Error) => void,
): void {
  const relative = path.relative(root, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    const error = Object.assign(new Error('File is outside its root.'), { status: 403, expose: false });
    if (callback) callback(error);
    else throw error;
    return;
  }
  const options = { root, dotfiles: 'deny' as const };
  if (callback) res.sendFile(relative, options, callback);
  else res.sendFile(relative, options);
}

/**
 * Last error handler. Express 5 forwards rejected promises from async route
 * handlers here (Express 4 left them unhandled). The default final handler
 * writes the stack trace into the response unless NODE_ENV is "production",
 * which the server bundle does not set; this handler answers with the status
 * and a message only.
 */
export const jsonErrorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const candidate = (error as { status?: unknown; statusCode?: unknown } | null)?.status
    ?? (error as { statusCode?: unknown } | null)?.statusCode;
  const status = typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate < 600
    ? candidate
    : 500;
  const expose = status < 500 && (error as { expose?: unknown } | null)?.expose === true
    && error instanceof Error;
  res.status(status).json({ error: expose ? (error as Error).message : STATUS_CODES[status] ?? 'Error' });
};
