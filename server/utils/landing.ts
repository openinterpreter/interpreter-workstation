import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, readFileSync, readSync, writeSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

type Owner = { runtimeInstanceId: string; initializedOwnerGeneration: number | null };
type Profile = { profileId?: string; profileVersion?: string; profileSha256?: string };
type Preparation =
  | { closeOnly?: false; prepare(signal: AbortSignal): Promise<() => void> }
  | { closeOnly: true; prepareClose(signal: AbortSignal): Promise<(checkTime: () => void) => Promise<void>> };
type Landing = Preparation & {
  observe(): Owner & Profile & { wakeReceiptFormat: 1 | null };
  read(bytes: Buffer): number | undefined;
  write(frame: Buffer): void;
};
const refusal = () => Error('Isolated startup refused');
const frame = (value: object) => Buffer.from(JSON.stringify(value) + '\n');

/** Only the supervisor has the peer. Half-close delimits the *entire*
 * authorization, not just the first valid line of an untrusted stream. */
export async function runLanding(io: Landing, deadline: number): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  function checkTime() {
    if (signal.aborted || performance.now() >= deadline) throw refusal();
  }
  const exchange = async () => {
    checkTime();
    if (io.read(Buffer.alloc(1)) !== undefined) throw refusal();
    // The launcher decides the only legal exchange before any input. The
    // close-only branch never obtains a capability to release dispatch.
    const action = io.closeOnly
      ? { closeOnly: true as const, retire: await io.prepareClose(signal) }
      : { closeOnly: false as const, commit: await io.prepare(signal) };
    checkTime();
    const proof = { ...io.observe() };
    const snapshot = JSON.stringify(proof);
    const { runtimeInstanceId, initializedOwnerGeneration: generation,
      wakeReceiptFormat, profileId, profileVersion, profileSha256 } = proof;
    if (!profileId || !profileVersion || !profileSha256 || !runtimeInstanceId ||
        generation === null || !Number.isSafeInteger(generation) || generation < 0 ||
        wakeReceiptFormat !== 1) throw refusal();
    const binding = { nonce: randomBytes(32).toString('hex'), runtimeInstanceId, initializedOwnerGeneration: generation };
    const ready = frame({ type: 'READY', ...binding, wakeReceiptFormat, profileId, profileVersion,
      profileSha256, isolated: true, ...(action.closeOnly && { closeOnly: true }) });
    if (ready.length >= 4096 || io.read(Buffer.alloc(1)) !== undefined) throw refusal();
    checkTime();
    io.write(ready);
    const expected = frame({ type: action.closeOnly ? 'CLOSE' : 'RELEASE', ...binding });
    const input = Buffer.alloc(expected.length + 1);
    let offset = 0;
    for (;;) {
      checkTime();
      if (snapshot !== JSON.stringify(io.observe())) throw refusal();
      const count = io.read(input.subarray(offset));
      if (count === undefined) { await delay(20); continue; }
      if (count === 0) break;
      offset += count;
      if (!input.subarray(0, offset).equals(expected.subarray(0, offset))) throw refusal();
    }
    if (offset !== expected.length || snapshot !== JSON.stringify(io.observe())) throw refusal();
    if (action.closeOnly) {
      checkTime();
      await action.retire(checkTime);
      const retired = { ...proof, initializedOwnerGeneration: null, wakeReceiptFormat: null };
      if (JSON.stringify(retired) !== JSON.stringify(io.observe())) throw refusal();
      // A late teardown after the deadline must never produce a receipt.
      checkTime();
      io.write(frame({ type: 'CLOSED', ...binding }));
      return;
    }
    // No yield between final observation, release and ACK. A lost ACK is an
    // unknown result, never permission to send a second release.
    checkTime();
    action.commit();
    io.write(frame({ type: 'ACK', ...binding }));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([exchange(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(refusal()), Math.max(0, deadline - performance.now()));
    })]);
  } catch {
    controller.abort();
    throw refusal();
  } finally { clearTimeout(timer); }
}

/** Linux child end of an inherited unnamed AF_UNIX socketpair. Never open a
 * pathname or listener. Verify O_NONBLOCK before any read or write, including
 * on runtimes where net.Socket({fd}) isn't implemented. */
export async function acceptLanding(fd: 3, deadline: number, deps: Preparation & Pick<Landing, 'observe'>) {
  if (process.platform !== 'linux' || fd !== 3) throw refusal();
  const stat = fstatSync(fd);
  const flags = () => parseInt(readFileSync('/proc/self/fdinfo/3', 'utf8').match(/^flags:\s*([0-7]+)$/m)?.[1] ?? '', 8);
  if (!stat.isSocket() || !(flags() & constants.O_NONBLOCK) ||
      !readFileSync('/proc/self/net/unix', 'utf8').split('\n').some(line => {
        const fields = line.trim().split(/\s+/);
        return fields.length === 7 && fields[4] === '0001' && fields[5] === '03' && fields[6] === String(stat.ino);
      })) throw refusal();
  try {
    // Inherited across exec by construction. Bun can pass even an unlisted
    // fd to getconf, --version and the stdio owner. Re-seal before prepare.
    const closeOnExec = 0o2000000;
    if (!(flags() & closeOnExec) && process.versions.bun) {
      const ffiModule = 'bun:ffi';
      const { dlopen } = await import(ffiModule);
      const libc = dlopen('libc.so.6', { fcntl: { args: ['i32', 'i32', 'i32'], returns: 'i32' } });
      try {
        if (libc.symbols.fcntl(fd, 2 /* F_SETFD */, 1 /* FD_CLOEXEC */) !== 0) throw refusal();
      } finally { libc.close(); }
    }
    if (!(flags() & closeOnExec)) throw refusal();
    await runLanding({
      ...deps,
      read(bytes) {
        try { return readSync(fd, bytes, 0, bytes.length, null); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
          return undefined;
        }
      },
      write(bytes) { if (writeSync(fd, bytes) !== bytes.length) throw refusal(); },
    }, deadline);
  } finally { closeSync(fd); }
}
