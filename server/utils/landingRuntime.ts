import { prepareClosingOwner, prepareLandingOwner, runtimeOwnerMetadata } from '../../src/lib/codex/service';
import { acceptLanding } from './landing';
import { readyWakeSources, stopWakeSources, wakeReceiptFormat, wakeSources } from './wakeSourcesRuntime';
import { workerProfileMetadata } from './workerProfile';

export async function landWorker(fd: 3, deadline: number, closeOnly = false): Promise<void> {
  const observe = () => ({ ...runtimeOwnerMetadata(), ...workerProfileMetadata(), wakeReceiptFormat: wakeReceiptFormat() });
  if (closeOnly) {
    // On refusal leave any unretired claim fenced. The ordinary best-effort
    // stop must not race strict retirement or erase evidence of a bad lock.
    return acceptLanding(fd, deadline, {
      closeOnly: true, observe,
      async prepareClose(signal) {
        const reader = wakeSources;
        await readyWakeSources('close-only');
        signal.throwIfAborted();
        const close = await prepareClosingOwner(signal);
        return async checkTime => {
          if (reader !== wakeSources) throw Error('Wake reader changed');
          await close();
          checkTime();
          if (reader !== wakeSources || wakeReceiptFormat() !== 1) throw Error('Wake reader changed');
          await reader.retireIsolation(checkTime);
          checkTime();
          if (reader !== wakeSources) throw Error('Wake reader changed');
        };
      },
    });
  }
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
      observe,
    });
  } catch {
    // Fatal, never fall back to normal startup. The supervisor also owns
    // a hard deadline for the entire group including a wedged filesystem.
    await stopWakeSources();
    throw Error('Isolated startup refused');
  }
}
