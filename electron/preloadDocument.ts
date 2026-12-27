// Never let an unexpected document inherit the bridge on navigation.
export function isSandboxedLinuxPreload(): boolean {
  if (process.platform !== 'linux') return false;
  const expected = process.argv.find(arg => arg.startsWith('--interpreter-document='))?.split('=', 2)[1];
  if (!expected && !process.sandboxed) return false; // Existing AppImage preload
  const actual = new URL((globalThis as unknown as { location: { href: string } }).location.href);
  actual.hash = '';
  if (!process.sandboxed || !process.contextIsolated || !process.isMainFrame ||
      !expected || actual.href !== decodeURIComponent(expected)) {
    throw new Error('Untrusted desktop document');
  }
  return true;
}
