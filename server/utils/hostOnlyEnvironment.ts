/** Service-process variables that authorize the host itself: the operator
 * route bearer, the host's own live model key, supervisor signing and the
 * remote access credentials. An agent shell never receives them, including
 * a machine-run shell that otherwise inherits the whole environment. These
 * are runtime `exclude` patterns (case-insensitive, `*` matches any run). */
export const HOST_ONLY_SHELL_EXCLUDES: readonly string[] = Object.freeze([
  'WORKSTATION_WAKE_TOKEN',
  'INTERPRETER_LIVE_*',
  'INTERPRETER_SUPERVISOR_*',
  'INTERPRETER_WORKSTATION_PASSWORD',
  'INTERPRETER_WORKSTATION_SESSION_SECRET',
  'INTERPRETER_PUBLIC_THREAD_TOKEN',
  'INTERPRETER_OVERLAY_DEBUG_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  '*_TICKET_KEY',
  '*_GUEST_PASSWORD',
]);
