import { execFileSync } from 'node:child_process';

// A stalled registry fetch must not consume an entire 45-minute E2E shard.
const INSTALL_TIMEOUT_MS = 180_000;

export function installSimpleRuntime({
  command,
  cwd,
  platform = process.platform,
  exec = execFileSync,
}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      exec(command, ['install', '--frozen-lockfile', '--prod'], {
        cwd,
        stdio: 'inherit',
        shell: platform === 'win32',
        timeout: INSTALL_TIMEOUT_MS,
        env: { ...process.env, npm_config_manage_package_manager_versions: 'false' },
      });
      return;
    } catch (error) {
      if (error?.code !== 'ETIMEDOUT') throw error;
      if (attempt === 2) {
        throw new Error('Simple interface runtime install failed after 2 attempts (timed out)', { cause: error });
      }
      console.warn('Simple interface runtime install timed out; retrying once.');
    }
  }
}
