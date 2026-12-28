import {
  feedbackBody, publicFeedbackEnabled, PUBLIC_FEEDBACK_URL, type FeedbackResult, type FeedbackRuntime,
} from '../../shared/publicFeedback';

let pending = false;

export async function sendPublicFeedback(
  runtime: FeedbackRuntime, reviewed: unknown, confirmed: unknown,
): Promise<FeedbackResult> {
  if (!publicFeedbackEnabled() || confirmed !== true || pending ||
      typeof reviewed !== 'string' || reviewed.length > 65536) return 'rejected';
  try {
    const message = JSON.parse(reviewed)?.message;
    if (typeof message !== 'string' || feedbackBody(runtime, message) !== reviewed) return 'rejected';
  } catch {
    return 'rejected';
  }

  pending = true;
  try {
    const response = await fetch(PUBLIC_FEEDBACK_URL, {
      method: 'POST', body: reviewed, headers: { 'Content-Type': 'application/json' },
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 201 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 429) return 'limited';
      return response.status >= 400 && response.status < 500 ? 'rejected' : 'unconfirmed';
    }
    const receipt = await response.json();
    if (!receipt || typeof receipt !== 'object' || !('success' in receipt) || !('id' in receipt)) return 'unconfirmed';
    return receipt.success === true && typeof receipt.id === 'string' && /^[0-9a-f]{32}$/.test(receipt.id)
      ? 'sent' : 'unconfirmed';
  } catch {
    // A timeout or lost receipt can occur after storage. Never replay the request.
    return 'unconfirmed';
  } finally {
    pending = false;
  }
}
