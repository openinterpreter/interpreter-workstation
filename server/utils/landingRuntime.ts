import { prepareLandingOwner, runtimeOwnerMetadata } from '../../src/lib/codex/service';
import { acceptLanding } from './landing';
import { readyWakeSources, stopWakeSources, wakeReceiptFormat, wakeSources } from './wakeSourcesRuntime';
import { workerProfileMetadata } from './workerProfile';

export async function landWorker(fd: 3, deadline: number): Promise<void> {
  try {
    await acceptLanding(fd, deadline, {
      async prepare(signal) {
        await readyWakeSources('isolated');
        signal.throwIfAborted();
        const activate = await prepareLandingOwner(signal);
        return () => {
          activate();
          wakeSources.releaseIsolation();
        };
      },
      observe: () => ({ ...runtimeOwnerMetadata(), ...workerProfileMetadata(), wakeReceiptFormat: wakeReceiptFormat() }),
    });
  } catch {
    // Fatal, never fall back to normal startup. The supervisor also owns
    // a hard deadline for the entire group including a wedged filesystem.
    await stopWakeSources();
    throw Error('Isolated startup refused');
  }
}
