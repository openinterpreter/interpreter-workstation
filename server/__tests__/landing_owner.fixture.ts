// Linux fault injection in a disposable child only. Simulate an interrupted
// write before publication and a crash with the recovery flock held.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WakeSources } from '../utils/wakeSources';

const [root, fault] = process.argv.slice(2);
if (!root || root !== process.env.HOME || process.platform !== 'linux') throw Error('Bad fixture root');
const refuse = async (): Promise<never> => { throw Error('Unexpected dispatch'); };
const owner = new WakeSources({ inspect: refuse, start: refuse, steer: refuse }, root);
function interrupt() {
  process.kill(process.pid, 'SIGKILL');
  throw Error('Fault did not terminate fixture');
}
if (fault === 'stage') {
  Object.assign(owner, { writeOwner(dir: string) {
    writeFileSync(join(dir, 'owner.json'), '{"pid":', { flag: 'wx', mode: 0o600 });
    interrupt();
  } });
} else if (fault === 'reclaim') {
  Object.assign(owner, { assertOwnerGone: interrupt });
} else if (fault !== 'retire') throw Error('Unknown cut point');

await owner.initialize('isolated');
if (fault === 'retire') {
  process.stdout.write('READY\n');
  if (await Bun.stdin.text() !== 'retire\n') throw Error('Missing retire signal');
  await owner.stop();
  process.exit(0);
}
throw Error('Missed fault');
