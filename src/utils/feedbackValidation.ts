const MIN_FEEDBACK_LENGTH = 10;

export function isMeaningfulFeedbackMessage(message: string): boolean {
  return message.trim().length >= MIN_FEEDBACK_LENGTH;
}

// Best effort for pasted diagnostics. Users must still review the copied text.
function redactFeedbackText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/\b(?:https?|file):\/\/[^\s<>"']+/gi, '[URL]')
    .replace(/(?:[A-Za-z]:[\\/]Users[\\/]|\/(?:Users|home)\/)[^\s<>"']+/gi, '[PATH]')
    .replace(/(?:\b|_)(?:authorization|cookie|api[_ -]?key|(?:access|refresh|auth|session|upload|id)[_ -]?token|token|password|(?:client[_ -]?)?secret|(?:report[_ -]?)?passcode|upload[_ -]?capability)["']?\s*[:=][^\r\n]*/gi, '[REDACTED]')
    .replace(/\bBearer\s+[^\s,;]+|\bBasic\s+[a-z\d+/=]{16,}|\b(?:sk-|ghp_|github_pat_)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, '[REDACTED]');
}

// Avoid copying pasted contact details.
export function redactOrdinaryFeedback(text: string): string {
  return redactFeedbackText(text).replace(/\S+/gu, word =>
    /[^@]@[^@]+\.[^@]/u.test(word) ? '[EMAIL]' : word);
}
