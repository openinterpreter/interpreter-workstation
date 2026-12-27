import type { v2 } from '../../../server/handlers/codex-generated-types/index';

// Only fixed categories cross the Local error boundary. Never classify by
// provider prose, elapsed time or an unqualified interruption.
export type LocalFailure = 'local.notInstalled' | 'local.missingEngine' | 'local.historyBlocked'
  | 'local.timeout' | 'local.interrupted' | 'local.unknown';

export function localTurnFailure(error?: v2.TurnError | null): LocalFailure {
  const info = error?.codexErrorInfo;
  if (info && typeof info === 'object') {
    const code = 'httpConnectionFailed' in info ? info.httpConnectionFailed?.httpStatusCode
      : 'responseStreamConnectionFailed' in info ? info.responseStreamConnectionFailed?.httpStatusCode
      : 'responseStreamDisconnected' in info ? info.responseStreamDisconnected?.httpStatusCode
      : 'responseTooManyFailedAttempts' in info ? info.responseTooManyFailedAttempts?.httpStatusCode : null;
    if (code === 408 || code === 504) return 'local.timeout';
  }
  return 'local.unknown';
}

export function localFailureKey(value: unknown): LocalFailure {
  switch (value) {
    case 'local.timeout':
    case 'local.notInstalled':
    case 'local.missingEngine':
    case 'local.historyBlocked':
    case 'local.interrupted':
      return value;
    default:
      return 'local.unknown';
  }
}
