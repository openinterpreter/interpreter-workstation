import { distributionProductConfig } from './productConfig';

export const PUBLIC_FEEDBACK_URL = 'https://www.openinterpreter.com/v0/feedback/public';

export function publicFeedbackEnabled(): boolean {
  return distributionProductConfig.id === 'official'
    && distributionProductConfig.publicFeedbackUrl === PUBLIC_FEEDBACK_URL;
}

export type FeedbackRuntime = { version: string; platform: string; arch: string };
export type FeedbackResult = 'sent' | 'limited' | 'rejected' | 'unconfirmed';

export function validFeedbackMessage(message: string): boolean {
  return message.length <= 8192 && [...message.trim()].length >= 10
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u.test(message)
    && new TextEncoder().encode(message).length <= 8192;
}

// The same immutable string is displayed, checked against the running desktop
// again in main, then posted without adding fields or re-encoding the message.
export function feedbackBody({ version, platform, arch }: FeedbackRuntime, message: string): string | null {
  if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?(?:\+[a-zA-Z0-9.-]{1,16})?$/.test(version)
    || !['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)
    || !validFeedbackMessage(message)) return null;
  return JSON.stringify({ origin: 'workstation', version, platform, arch, message }, null, 2);
}
