import { open } from 'node:fs/promises';
import type { FeedbackSubmitRequest, FeedbackSubmitResponse } from '../ipc/registry';
import {
  isMeaningfulFeedbackMessage, MAX_ATTACHMENT_BYTES, MAX_EMAIL_BYTES,
  MAX_IMAGES, MAX_MESSAGE_BYTES, redactFeedbackText, redactOrdinaryFeedback,
} from '../../shared/feedback';
import {
  needsSignedFeedback, requireSignedFeedback, submitSignedFeedback, type FeedbackOriginal,
} from './feedbackSignedUpload';

type FeedbackOptions = {
  publicUrl: string;
  diagnosticsUrl: string;
  version: string;
  getLogPath: () => string | null;
  fetchImpl?: typeof fetch;
};

const invalid = { success: false, error: 'invalid' } as const;
const tooLarge = { success: false, error: 'tooLarge' } as const;
const failed = { success: false, error: 'failed' } as const;

function validEndpoint(url: string, path: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && url === parsed.origin + path;
  } catch {
    return false;
  }
}

// Ordinary intake accepts a bounded release version and desktop runtime identifiers.
function supportsOrdinaryFeedback(version: string): boolean {
  return ['darwin', 'win32', 'linux', 'macos', 'windows'].includes(process.platform)
    && ['x64', 'arm64', 'x86_64', 'aarch64'].includes(process.arch)
    && /^\d{1,5}(?:\.\d{1,5}){2}(?:-[\da-z.-]{1,24})?(?:\+[\da-z.-]{1,16})?$/i.test(version);
}

// The common email check already requires one @ and a dotted domain.
function validReplyAddress(email: string): boolean {
  const [name, host] = email.split('@');
  return name.length <= 64
    && name.split('.').every(atom => /^[\w!#$%&'*+/=?^`{|}~-]+$/.test(atom))
    && host.split('.').every(label => /^[a-z0-9-]{1,63}$/i.test(label)
      && !label.startsWith('-') && !label.endsWith('-'));
}

async function receipt(response: Response): Promise<FeedbackSubmitResponse> {
  if (response.status === 413) return tooLarge;
  if (response.status === 429) return { success: false, error: 'rateLimited' };
  if (response.status === 400 || response.status === 422) return invalid;
  if (!response.ok || response.redirected) return failed;
  const reader = response.body?.getReader();
  if (!reader) return failed;
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16 * 1024) {
      await reader.cancel();
      return failed;
    }
    chunks.push(value);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { success?: unknown; id?: unknown } | null;
  return result?.success === true && typeof result.id === 'string' && /^[a-f0-9]{32}$/.test(result.id)
    ? { success: true, id: result.id } : failed;
}

// Only the current log, never configuration files, directory listings or relay traces.
async function readDiagnosticLog(path: string | null, limit: number): Promise<string | null> {
  if (!path) throw new Error('No active log');
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw new Error('Missing log data');
    if (stat.size > limit) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, stat.size, 0);
    if (bytesRead !== stat.size) throw new Error('Incomplete log');
    // Session logs can contain account addresses unrelated to the chosen reply email.
    // Match whole whitespace-delimited tokens, including JSON and display-name wrappers.
    return redactFeedbackText(buffer.toString('utf8')).replace(/(?<!\S)\S+@\S+/g, '[EMAIL]');
  } finally {
    await file.close();
  }
}

export async function submitFeedback(
  request: FeedbackSubmitRequest,
  { publicUrl, diagnosticsUrl, version, getLogPath, fetchImpl = fetch }: FeedbackOptions,
): Promise<FeedbackSubmitResponse> {
  try {
    if (!request || typeof request.message !== 'string' ||
        (request.email !== undefined && typeof request.email !== 'string')) return invalid;
    if (Buffer.byteLength(request.message) > MAX_MESSAGE_BYTES ||
        Buffer.byteLength(request.email ?? '') > MAX_EMAIL_BYTES) return tooLarge;
    const email = request.email?.trim() ?? '';
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return invalid;
    const text = request.message.trim();
    const message = request.kind === 'feedback' ? redactOrdinaryFeedback(text) : redactFeedbackText(text);
    if (!isMeaningfulFeedbackMessage(request.message) || !isMeaningfulFeedbackMessage(message)) return invalid;
    if (Buffer.byteLength(message) > MAX_MESSAGE_BYTES) return tooLarge;
    const metadata = { message, version, platform: process.platform, arch: process.arch };

    if (request.kind === 'feedback') {
      if (Object.keys(request).some(key => !['kind', 'message', 'email'].includes(key))) return invalid;
      if (!validEndpoint(publicUrl, '/v0/feedback/public') || !supportsOrdinaryFeedback(version)) {
        return { success: false, error: 'unavailable' };
      }
      // Allow tab, CR and LF. Reject malformed UTF-16 before JSON encoding.
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Surrogate}]/u.test(message) ||
          (email && !validReplyAddress(email))) return invalid;
      const body = JSON.stringify({ origin: 'workstation', ...metadata, ...(email ? { email } : {}) });
      if (Buffer.byteLength(body) > 64 * 1024) return tooLarge;
      return await receipt(await fetchImpl(publicUrl, {
        method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/json' }, body,
      }));
    }

    if (request.kind !== 'diagnostics' || !email || typeof request.includeLogs !== 'boolean' ||
        typeof request.reportPasscode !== 'string' || Buffer.byteLength(request.reportPasscode) < 12 ||
        Buffer.byteLength(request.reportPasscode) > 128 ||
        (request.images !== undefined && !Array.isArray(request.images))) return invalid;
    if (!validEndpoint(diagnosticsUrl, '/v0/feedback')) return { success: false, error: 'unavailable' };
    const images = request.images ?? [];
    if (images.length > MAX_IMAGES) return tooLarge;
    const originals: FeedbackOriginal[] = [];
    let total = 0;
    for (const image of images) {
      if (!image || typeof image.data !== 'string' || !image.data || typeof image.name !== 'string') return invalid;
      if (image.data.length > 4 * Math.ceil((MAX_ATTACHMENT_BYTES - total) / 3)) return tooLarge;
      const bytes = Buffer.from(image.data, 'base64');
      total += bytes.length;
      if (total > MAX_ATTACHMENT_BYTES) return tooLarge;
      const ext = image.name.slice(image.name.lastIndexOf('.') + 1).toLowerCase();
      if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) || !bytes.length) return invalid;
      const contentType = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
      originals.push({ name: 'image-' + (originals.length + 1) + '.' + ext, contentType,
        blob: new Blob([bytes], { type: contentType }) });
    }
    if (request.includeLogs) {
      const text = await readDiagnosticLog(getLogPath(), MAX_ATTACHMENT_BYTES - total);
      if (text === null || Buffer.byteLength(text) + total > MAX_ATTACHMENT_BYTES) return tooLarge;
      originals.push({ name: 'session.log', contentType: 'text/plain', blob: new Blob([text], { type: 'text/plain' }) });
    }

    const send: typeof fetch = (url, init) => fetchImpl(url, {
      ...init, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
    if (needsSignedFeedback(originals)) {
      await requireSignedFeedback(diagnosticsUrl, send);
      const id = await submitSignedFeedback(diagnosticsUrl, {
        ...metadata, email, reportPasscode: request.reportPasscode,
      }, originals, send);
      return { success: true, id };
    }
    const body = new FormData();
    for (const [key, value] of Object.entries({ ...metadata, email, report_passcode: request.reportPasscode })) {
      body.append(key, value);
    }
    for (const original of originals) {
      body.append(original.contentType === 'text/plain' ? 'logs' : 'images', original.blob, original.name);
    }
    return await receipt(await send(diagnosticsUrl, { method: 'POST', body }));
  } catch {
    // Exceptions, server bodies and signed URLs must never reach the renderer or logs.
    return failed;
  }
}
