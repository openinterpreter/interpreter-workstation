import { spyOn } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

// Own the entire profile, including markers, migration backups and legacy
// discovery. Restoring only config.json can leave a subsequent suite locked out.
export async function isolateSettingsHome() {
  const root = await mkdtemp(join(os.tmpdir(), 'settings-home-'));
  const previous = (['INTERPRETER_HOME', 'INTERPRETER_USER_DATA_DIR'] as const)
    .map(key => [key, process.env[key]] as const);
  const home = spyOn(os, 'homedir').mockReturnValue(root);
  process.env.INTERPRETER_HOME = join(root, 'runtime');
  process.env.INTERPRETER_USER_DATA_DIR = join(root, 'settings');
  return async () => {
    home.mockRestore();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true });
  };
}
