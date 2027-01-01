export interface InterpreterOverlayAccessState {
  allowed: boolean;
  reason: 'allowed' | 'error' | 'unsupported-platform';
  detail?: string;
}

// Local overlay access depends on platform support and OS permissions only.
export async function getInterpreterOverlayAccessState(
  _options?: { forceRefresh?: boolean },
): Promise<InterpreterOverlayAccessState> {
  return { allowed: true, reason: 'allowed' };
}
