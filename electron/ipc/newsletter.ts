import { validNewsletterEmail } from '../../shared/newsletter';
import { distributionProductConfig, newsletterEndpoint } from '../../shared/productConfig';
import type { NewsletterSubscribeRequest, NewsletterSubscribeResponse } from './registry';

let pending = false;

// Only called by the trusted main-frame IPC handler. Never forward the IPC
// object, read a response body, or propagate a transport error to the renderer.
export async function subscribeToNewsletter(request: NewsletterSubscribeRequest): Promise<NewsletterSubscribeResponse> {
  const endpoint = newsletterEndpoint();
  if (!endpoint) return 'unavailable';
  if (pending || request?.consent !== true || typeof request.email !== 'string') return 'failed';
  const email = request.email.trim();
  if (Buffer.byteLength(email) > 254 || !validNewsletterEmail(email)) return 'failed';

  const locale = typeof request.locale === 'string' && /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(request.locale)
    ? request.locale : 'en';
  const official = distributionProductConfig.id === 'official';
  const body = JSON.stringify(official
    ? { email, consent: true, locale, source: 'workstation', noticeVersion: 'v1' }
    : { email });
  if (Buffer.byteLength(body) > 1024) return 'failed';

  pending = true;
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) return 'unavailable';
    if (response.status === 429) return 'limited';
    if (official ? response.status === 204 : response.ok) return 'accepted';
    return 'failed';
  } catch {
    return 'failed';
  } finally {
    pending = false;
  }
}
