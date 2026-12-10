const BUILT_RENDERER_BYPASS_PREFIXES = [
  '/api',
  '/v1',
  '/mcp',
] as const;

function matchesRoutePrefix(pathname: string, prefix: string): boolean {
  const normalized = pathname.toLowerCase();
  return normalized === prefix || normalized.startsWith(`${prefix}/`);
}

export function shouldServeBuiltRendererRequest(method: string, pathname: string): boolean {
  if (method !== 'GET') {
    return false;
  }

  return !BUILT_RENDERER_BYPASS_PREFIXES.some((prefix) => matchesRoutePrefix(pathname, prefix));
}
