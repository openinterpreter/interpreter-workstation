// Express 5 helpers that keep the request behaviour the server had under
// Express 4. Each one exists because of a specific Express 5 / router 2 /
// body-parser 2 / send 1 change; see the PR that introduced them.
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import type { ErrorRequestHandler, RequestHandler, Response } from 'express';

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

/**
 * `res.sendFile` for an absolute, already resolved path with Express 4's
 * dot-file rule. send 1 (Express 5) refuses a path when any directory on it
 * starts with a dot (for example an asset root below `~/.cache`); send 0
 * (Express 4) refused only a dot-file basename. Serving the basename from its
 * directory as `root` applies the dot-file rule to the basename only, as
 * before. A path that is not absolute and normalised is passed through
 * unchanged, so send's own refusal applies to it.
 */
export function sendResolvedFile(
  res: Response,
  filePath: string,
  callback?: (error?: Error) => void,
): void {
  if (!path.isAbsolute(filePath) || path.resolve(filePath) !== filePath) {
    if (callback) res.sendFile(filePath, callback);
    else res.sendFile(filePath);
    return;
  }
  const options = { root: path.dirname(filePath) };
  if (callback) res.sendFile(path.basename(filePath), options, callback);
  else res.sendFile(path.basename(filePath), options);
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
