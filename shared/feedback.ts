// Set only after the account-free receiver and its contract have been verified.
// Never derive this from account, telemetry or protected upload endpoints.
export const PUBLIC_FEEDBACK_URL: string = '';

export const MAX_MESSAGE_BYTES = 8192;
export const MAX_EMAIL_BYTES = 254;
export const MAX_IMAGES = 16;
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;

export function isMeaningfulFeedbackMessage(message: string): boolean {
  return Array.from(message.trim()).length >= 10;
}

// Best effort for pasted diagnostics. Users must still review free text and images.
export function redactFeedbackText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/\b(?:https?|file):\/\/[^\s<>"']+/gi, '[URL]')
    .replace(/(?:[A-Za-z]:[\\/]Users[\\/]|\/(?:Users|home)\/)[^\s<>"']+/gi, '[PATH]')
    .replace(/(?:\b|_)(?:authorization|cookie|api[_ -]?key|(?:access|refresh|auth|session|upload|id)[_ -]?token|token|password|(?:client[_ -]?)?secret|(?:report[_ -]?)?passcode|upload[_ -]?capability)["']?\s*[:=][^\r\n]*/gi, '[REDACTED]')
    .replace(/\bBearer\s+[^\s,;]+|\bBasic\s+[a-z\d+/=]{16,}|\b(?:sk-|ghp_|github_pat_)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, '[REDACTED]');
}

// Keep pasted contacts separate from the optional reply address.
export function redactOrdinaryFeedback(text: string): string {
  return redactFeedbackText(text).replace(/\S+/gu, word =>
    /[^@]@[^@]+\.[^@]/u.test(word) ? '[EMAIL]' : word);
}
