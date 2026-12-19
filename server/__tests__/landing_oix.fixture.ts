// Run only in the supervisor's disposable home. Keep the transport, resolver,
// version/help probes and stdio spawn real, even for rejected executables.
import { mock } from 'bun:test';
import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as paths from '../utils/bundledRuntimePaths';

const root = process.cwd();
assert(process.env.NODE_ENV === 'test' && root === process.env.HOME &&
  root === process.env.INTERPRETER_USER_DATA_DIR && process.env.INTERPRETER_HOME === join(root, 'home'));
assert([undefined, 'fixture-stdio', join(root, 'fixture-stdio')].includes(process.env.INTERPRETER_OIX_PATH));

const forbidden = () => {
  writeFileSync(join(root, 'forbidden'), 'unexpected fallback, launcher or server');
  throw Error('Unexpected fallback, launcher or server');
};
mock.module('../utils/bundledRuntimePaths', () => ({
  ...paths,
  resolveBundledResourceCandidates({ packagedSegments }: { packagedSegments: string[] }) {
    if (packagedSegments[0] === 'oix') forbidden();
    return []; // No host resources or skills.
  },
}));
const cli = await import('../utils/interpreterCliRuntime');
mock.module('../utils/interpreterCliRuntime', () => ({ ...cli, materializeInterpreterCliLauncher: forbidden }));
mock.module('../server', forbidden);
const { runStandaloneCli } = await import('../standalone');
await runStandaloneCli(['--worker-profile', join(root, 'worker.json'), '--landing-fd', '3', '--landing-close-only']);
