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

const HOST_ONLY_NAME_PATTERNS: readonly RegExp[] = HOST_ONLY_SHELL_EXCLUDES.map(pattern =>
  new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'));

/** Whether a variable name is host-only, with the runtime's `exclude`
 * semantics (case-insensitive, `*` matches any run). */
export function isHostOnlyEnvironmentName(name: string): boolean {
  return HOST_ONLY_NAME_PATTERNS.some(pattern => pattern.test(name));
}

/** A copy of `env` without the host-only names. Used for every child that
 * runs model-directed code: the runtime itself (whose shell snapshot captures
 * the runtime's own environment, unfiltered by the thread's shell policy) and
 * the js_repl kernel. Only the Workstation server process reads these values. */
export function withoutHostOnlyEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isHostOnlyEnvironmentName(name)));
}
