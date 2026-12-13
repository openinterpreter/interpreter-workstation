#!/usr/bin/env node
// Retry only transient Apple RFC-3161 timestamp service failures during macOS
// code signing. Invalid identities, entitlements, verification checks, and all
// other errors preserve their original nonzero exit status immediately.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CODESIGN_BINARY = '/usr/bin/codesign';
export const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 35_000];

export function isSigningWithTimestamp(args) {
  const hasSign = args.some((arg) => arg === '--sign' || arg.startsWith('--sign=') || arg === '-s');
  return hasSign && !args.includes('--timestamp=none');
}

export function isTransientCodesignTimestampFailure(output) {
  return /The timestamp service is not available|A timestamp was expected but was not found|(?:unable to communicate|could not connect|connection[^\n]*(?:reset|refused|timed out|failed)|network[^\n]*(?:unreachable|down|lost))[^\n]*timestamp|timestamp[^\n]*(?:timed out|temporarily unavailable|unreachable|502|503|504)/i.test(output);
}

function snapshotCodesignTempFiles(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.startsWith('-')) {
    return null;
  }
  const directory = path.dirname(targetPath);
  if (!existsSync(directory)) {
    return null;
  }
  try {
    const existing = new Set(
      readdirSync(directory).filter((entry) => entry.endsWith('.cstemp')),
    );
    return { directory, existing };
  } catch {
    return null;
  }
}

function cleanupNewCodesignTempFiles(snapshot) {
  if (!snapshot) return;
  try {
    for (const entry of readdirSync(snapshot.directory)) {
      if (entry.endsWith('.cstemp') && !snapshot.existing.has(entry)) {
        rmSync(path.join(snapshot.directory, entry), { force: true, recursive: true });
      }
    }
  } catch {
    // Best-effort cleanup of partial codesign scratch files before retry.
  }
}

function runCodesignOnce(binary, args) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ['inherit', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderrChunks.push(Buffer.from(chunk)));
    child.on('error', (error) => {
      resolve({
        code: error?.code === 'ENOENT' ? 127 : 1,
        signal: null,
        spawnError: error,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat([
          ...stderrChunks,
          Buffer.from(`[codesign-retry] Failed to execute ${binary}: ${error.code ?? error.message}\n`),
        ]),
      });
    });
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? 1,
        signal,
        spawnError: null,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

export async function retryTransientCodesign(args, options = {}) {
  const binary = options.binary ?? DEFAULT_CODESIGN_BINARY;
  const delays = options.delays ?? DEFAULT_RETRY_DELAYS_MS;
  const delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const execute = options.execute ?? ((argv) => runCodesignOnce(binary, argv));

  if (!Array.isArray(delays) || delays.some((ms) => !Number.isInteger(ms) || ms < 0)) {
    throw new Error('Invalid codesign retry delay schedule.');
  }

  const maxAttempts = delays.length + 1;
  const retryEligible = isSigningWithTimestamp(args);
  const tempSnapshot = retryEligible ? snapshotCodesignTempFiles(args.at(-1)) : null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await execute(args);
    if (result.code === 0 && !result.signal && !result.spawnError) {
      if (result.stdout.length > 0) stdout.write(result.stdout);
      if (result.stderr.length > 0) stderr.write(result.stderr);
      return 0;
    }

    const combinedText = `${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`;
    const shouldRetry =
      retryEligible &&
      !result.signal &&
      !result.spawnError &&
      attempt < maxAttempts &&
      isTransientCodesignTimestampFailure(combinedText);

    if (!shouldRetry) {
      if (result.stdout.length > 0) stdout.write(result.stdout);
      if (result.stderr.length > 0) stderr.write(result.stderr);
      return result.code || 1;
    }

    cleanupNewCodesignTempFiles(tempSnapshot);
    const waitMs = delays[attempt - 1];
    stderr.write(
      `[codesign-retry] Transient Apple timestamp failure on attempt ${attempt}/${maxAttempts}; retrying in ${waitMs}ms.\n`,
    );
    await delay(waitMs);
  }

  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await retryTransientCodesign(process.argv.slice(2));
}
