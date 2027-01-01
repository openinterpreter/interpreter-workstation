// Sandboxed Linux preloads cannot import node:path or node:url.
// Keep these operations lexical, with no filesystem access or IPC.
export function preloadPaths(cwd: string) {
  function normalize(value: string) {
    const parts: string[] = [];
    const absolute = value.startsWith('/');
    for (const part of value.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
        else if (!absolute) parts.push(part);
      } else parts.push(part);
    }
    if (absolute && !parts.length) return '/';
    return (absolute ? '/' : '') + (parts.join('/') || '.') + (value.endsWith('/') ? '/' : '');
  }
  function resolve(...args: string[]) {
    let value = cwd;
    for (const arg of args) value = arg.startsWith('/') ? arg : value + '/' + arg;
    return normalize(value).replace(/\/$/, '') || '/';
  }
  function relative(from: string, to: string) {
    const a = resolve(from).split('/').filter(Boolean);
    const b = resolve(to).split('/').filter(Boolean);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
  }
  function dirname(value: string) {
    const i = value.replace(/\/+$/, '').lastIndexOf('/');
    if (i <= 0) return value.startsWith('/') ? '/' : '.';
    return i === 1 && value.startsWith('//') ? '//' : value.slice(0, i);
  }
  function fileURL(value: string) {
    const url = new URL('file:///');
    const path = resolve(value);
    url.pathname = (path + (path !== '/' && value.endsWith('/') ? '/' : ''))
      .replace(/[%\\\t\n\r\[\]^|~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
    return url.href;
  }
  return {
    basename: (value: string) => value.replace(/\/+$/, '').split('/').pop()!,
    dirname, normalize, relative, resolve, fileURL,
    join: (...args: string[]) => normalize(args.filter(Boolean).join('/')),
    isAbsolute: (value: string) => value.startsWith('/'),
    sep: '/',
  };
}
