import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { getInterpreterAppDataDir } from '../configStore';

export const SUBMISSION_ID = /^[A-Za-z0-9_-]{1,160}$/;
export type SubmissionPhase = 'received' | 'turn_started' | 'terminal_success' |
  'terminal_failure' | 'terminal_no_turn' | 'terminal_refused';
const PHASES: readonly SubmissionPhase[] = ['received', 'turn_started', 'terminal_success',
  'terminal_failure', 'terminal_no_turn', 'terminal_refused'];
/** Why an input was refused before any native turn: it was never delivered. */
export type SubmissionRefusalReason = 'subagent_direct_input_unsupported';
const REFUSAL_REASONS: readonly SubmissionRefusalReason[] = ['subagent_direct_input_unsupported'];
export type SubmissionRefusal = { reason: SubmissionRefusalReason; parentThreadId?: string | null };
/** Phases recorded without a native turn: no input was admitted. */
const noTurnPhase = (phase: SubmissionPhase) => phase === 'terminal_no_turn' || phase === 'terminal_refused';
export const submissionTerminalPhase = (completed: boolean, observedTurn: boolean):
  'terminal_success' | 'terminal_failure' | 'terminal_no_turn' =>
  !observedTurn ? 'terminal_no_turn' : completed ? 'terminal_success' : 'terminal_failure';
/** The host and optional thread that handed this work to the receiving thread. */
export type SubmissionSender = { computer: string; thread?: string };
const SENDER_COMPUTER = /^[a-z][a-z0-9-]{1,62}$/;
/** An exact sender object, or null when the value has any other shape. */
export function parseSubmissionSender(value: unknown): SubmissionSender | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== 'computer' && key !== 'thread')) return null;
  if (typeof record.computer !== 'string' || !SENDER_COMPUTER.test(record.computer)) return null;
  if (record.thread !== undefined && (typeof record.thread !== 'string' || !SUBMISSION_ID.test(record.thread))) {
    return null;
  }
  return record.thread === undefined ? { computer: record.computer }
    : { computer: record.computer, thread: record.thread };
}
/** The single header line placed before a sender-attributed message. */
export function senderHeader(sender: SubmissionSender): string {
  return sender.thread ? `[Sender: ${sender.computer} thread ${sender.thread}]` : `[Sender: ${sender.computer}]`;
}
type Entry = { requestId: string; threadId: string; clientUserMessageId: string;
  phase: SubmissionPhase; turnId: string | null; at: string; sender?: SubmissionSender;
  reason?: SubmissionRefusalReason; parentThreadId?: string };
const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_RECEIPT_BYTES = 16_384;
// Only the exclusive begin winner owns transitions. Reject overlapping
// callbacks even across journal instances in its process; never queue a retry.
const advancing = new Set<string>();

export type SubmissionClaimStage = 'directory_create' | 'receipt_open' | 'receipt_verify' |
  'receipt_write' | 'receipt_sync' | 'directory_open' | 'directory_sync' | 'directory_close' | 'receipt_close';

/** A diagnostic boundary only. No path, raw message or filesystem cause
 * crosses it; a failed file flush or close never authorizes admission. */
export class SubmissionClaimUnavailable extends Error {
  readonly code: string;
  readonly syscall: string;

  constructor(readonly stage: SubmissionClaimStage, error: unknown) {
    super('Native submission claim unavailable');
    const errno = error as NodeJS.ErrnoException | null | undefined;
    this.code = typeof errno?.code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(errno.code)
      ? errno.code : 'unknown';
    this.syscall = typeof errno?.syscall === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(errno.syscall)
      ? errno.syscall : 'unknown';
  }
}

/** An immutable, exclusive per-ID claim and bounded event tail. Two servers
 * cannot claim the same native ID; uncertain claims are never recycled.
 * An unavailable claim denies admission before any native work. */
export class NativeSubmissionJournal {
  private readonly directory: string;
  private readonly windows = process.platform === 'win32';
  constructor(root = getInterpreterAppDataDir()) {
    this.directory = path.join(root, 'native-submission-receipts');
  }

  private filename(threadId: string, clientUserMessageId: string): string {
    if (!THREAD_ID.test(threadId) || !SUBMISSION_ID.test(clientUserMessageId)) {
      throw new Error('Exact saved native thread and client ID required');
    }
    return path.join(this.directory, createHash('sha256').update(JSON.stringify([threadId, clientUserMessageId]))
      .digest('hex') + '.jsonl');
  }

  private async checkDirectory() {
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid submission directory');
  }

  private async existing(filename: string, append = false) {
    const access = append ? constants.O_APPEND | constants.O_RDWR : constants.O_RDONLY;
    if (!this.windows) return open(filename, access | constants.O_NOFOLLOW);
    // Windows inherits the profile ACL; synthesized POSIX group/other bits
    // are not an ACL check. Never follow a link or append to a replacement.
    await this.checkDirectory();
    const before = await lstat(filename);
    if (!before.isFile() || before.nlink !== 1) throw new Error('Invalid submission receipt');
    // 'a' would recreate a vanished claim. r+ never creates or truncates.
    const file = await open(filename, append ? 'r+' : 'r');
    try {
      const actual = await file.stat();
      if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== before.dev ||
          actual.ino !== before.ino || actual.size !== before.size) {
        throw new Error('Submission receipt changed');
      }
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async snapshot(file: FileHandle, threadId: string, clientUserMessageId: string) {
    const stat = await file.stat();
    if (!stat.isFile() || (!this.windows && (stat.mode & 0o077) !== 0) || stat.size > MAX_RECEIPT_BYTES) {
      throw new Error('Invalid submission receipt');
    }
    const bytes = await file.readFile();
    const raw = bytes.toString('utf8');
    // A complete JSON value without its row delimiter is still a torn write.
    if (!raw.endsWith('\n')) throw new Error('Incomplete submission receipt');
    const lines = raw.slice(0, -1).split('\n');
    if (lines.length > 16 || lines.some(line => !line.trim())) throw new Error('Incomplete submission receipt');
    const entries = lines.map(line => JSON.parse(line) as Entry);
    for (const entry of entries) {
      if (entry.threadId !== threadId || entry.clientUserMessageId !== clientUserMessageId ||
          !SUBMISSION_ID.test(entry.requestId) ||
          !PHASES.includes(entry.phase) ||
          (entry.turnId !== null && !SUBMISSION_ID.test(entry.turnId)) ||
          (entry.sender !== undefined && !parseSubmissionSender(entry.sender)) ||
          (entry.phase === 'terminal_refused'
            ? !REFUSAL_REASONS.includes(entry.reason as SubmissionRefusalReason)
            : entry.reason !== undefined) ||
          (entry.parentThreadId !== undefined &&
            (entry.phase !== 'terminal_refused' || !THREAD_ID.test(entry.parentThreadId)))) {
        throw new Error('Invalid submission receipt');
      }
    }
    if (entries[0].phase !== 'received' || entries.some(entry => entry.requestId !== entries[0].requestId)) {
      throw new Error('Invalid submission receipt claim');
    }
    let observedTurnId: string | null = null;
    let terminal = false;
    for (const [index, entry] of entries.entries()) {
      if (index === 0) {
        if (entry.turnId !== null) throw new Error('Invalid initial submission receipt');
        continue;
      }
      if (terminal || entry.phase === 'received' ||
          (entry.phase === 'turn_started' && (observedTurnId !== null || entry.turnId === null)) ||
          (noTurnPhase(entry.phase) && (observedTurnId !== null || entry.turnId !== null)) ||
          (!noTurnPhase(entry.phase) && entry.turnId === null) ||
          (observedTurnId !== null && entry.turnId !== observedTurnId)) {
        throw new Error('Invalid submission receipt transition');
      }
      if (entry.turnId !== null) observedTurnId = entry.turnId;
      if (entry.phase.startsWith('terminal_')) terminal = true;
    }
    return { entries, bytes };
  }

  // Validate the entire bounded tail and the named file on the same handle.
  // A replacement, new terminal event or disappearance is never retried.
  private async verifyTail(file: FileHandle, filename: string, expected: Buffer) {
    const bytes = Buffer.alloc(expected.length + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const actual = await file.stat();
    const named = await lstat(filename);
    if (bytesRead !== expected.length || !bytes.subarray(0, bytesRead).equals(expected) ||
        !actual.isFile() || !named.isFile() || actual.nlink !== 1 || named.nlink !== 1 ||
        actual.dev !== named.dev || actual.ino !== named.ino ||
        actual.size !== expected.length || named.size !== expected.length) {
      throw new Error('Submission claim changed');
    }
  }

  async begin(threadId: string, clientUserMessageId = `task_${randomUUID().replace(/-/g, '')}`,
    sender?: SubmissionSender) {
    if (sender !== undefined && !parseSubmissionSender(sender)) throw new Error('Invalid submission sender');
    const filename = this.filename(threadId, clientUserMessageId);
    let stage: SubmissionClaimStage = 'directory_create';
    let file;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (this.windows) await this.checkDirectory();
      stage = 'receipt_open';
      try {
        // Use the runtime's named exclusive-create mode on Windows, not
        // numeric POSIX flags. Never retry an uncertain reservation.
        file = await open(filename, this.windows ? 'wx' :
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return null;
        throw error;
      }
      const entry: Entry = { requestId: randomUUID(), threadId, clientUserMessageId,
        phase: 'received', turnId: null, at: new Date().toISOString(), ...(sender && { sender }) };
      stage = 'receipt_write';
      const bytes = Buffer.from(`${JSON.stringify(entry)}\n`);
      await file.writeFile(bytes);
      stage = 'receipt_sync';
      await file.sync();
      stage = 'directory_open';
      const directory = await open(this.directory, this.windows ? 'r' : constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        stage = 'directory_sync';
        await directory.sync();
      } catch (error) {
        const failure = error as NodeJS.ErrnoException | undefined;
        if (!this.windows || failure?.code !== 'EPERM' || failure.syscall !== 'fsync') {
          await directory.close().catch(() => {});
          throw error;
        }
        // As for wake state, Windows may refuse a directory flush. Require
        // an exact cold reopen below, not a power-loss durability claim.
      }
      stage = 'directory_close';
      await directory.close();
      stage = 'receipt_close';
      const completed = file;
      file = undefined;
      await completed.close();
      if (this.windows) {
        stage = 'receipt_verify';
        const saved = await this.existing(filename);
        try {
          if ((await saved.stat()).size !== bytes.length || !(await saved.readFile()).equals(bytes)) {
            throw new Error('Unverified submission receipt');
          }
        } finally { await saved.close(); }
      }
      return entry;
    } catch (error) {
      await file?.close().catch(() => {});
      throw new SubmissionClaimUnavailable(stage, error);
    }
  }

  async advance(entry: Entry, phase: Exclude<SubmissionPhase, 'received'>, turnId: string | null,
    refusal?: SubmissionRefusal) {
    if (turnId !== null && !SUBMISSION_ID.test(turnId)) throw new Error('Invalid native turn ID');
    if ((phase === 'terminal_refused') !== Boolean(refusal) ||
        (refusal && !REFUSAL_REASONS.includes(refusal.reason))) {
      throw new Error('Invalid submission refusal');
    }
    const filename = this.filename(entry.threadId, entry.clientUserMessageId);
    if (advancing.has(filename)) throw new Error('Submission transition in progress');
    advancing.add(filename);
    let file;
    try {
      file = await this.existing(filename, true);
      const { entries: prior, bytes } = await this.snapshot(file, entry.threadId, entry.clientUserMessageId);
      if (!prior?.length || prior[0].requestId !== entry.requestId) throw new Error('Submission claim changed');
      const last = prior[prior.length - 1];
      if (last.phase.startsWith('terminal_') || phase === 'turn_started' &&
          (last.phase !== 'received' || turnId === null) ||
          noTurnPhase(phase) && (last.phase !== 'received' || turnId !== null) ||
          phase !== 'turn_started' && !noTurnPhase(phase) && turnId === null ||
          last.phase === 'turn_started' && turnId !== last.turnId) {
        throw new Error('Invalid submission receipt transition');
      }
      // The parent is recorded only as an exact thread ID, never free text.
      const parentThreadId = refusal?.parentThreadId && THREAD_ID.test(refusal.parentThreadId)
        ? refusal.parentThreadId : undefined;
      const row = Buffer.from(`${JSON.stringify({ ...entry, phase, turnId, at: new Date().toISOString(),
        ...(refusal && { reason: refusal.reason }), ...(parentThreadId && { parentThreadId }) })}\n`);
      if (bytes.length + row.length > MAX_RECEIPT_BYTES) throw new Error('Submission receipt bound exceeded');
      await this.verifyTail(file, filename, bytes);
      const { bytesWritten } = await file.write(row, 0, row.length, bytes.length);
      if (bytesWritten !== row.length) throw new Error('Incomplete submission receipt');
      await file.sync();
      await this.verifyTail(file, filename, Buffer.concat([bytes, row]));
    } finally {
      try { await file?.close(); }
      finally { advancing.delete(filename); }
    }
  }

  async lookup(threadId: string, clientUserMessageId: string) {
    let file;
    try { file = await this.existing(this.filename(threadId, clientUserMessageId)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const { entries } = await this.snapshot(file, threadId, clientUserMessageId).finally(() => file.close());
    // The sender is claimed once, on the initial received record.
    const last = entries[entries.length - 1];
    return entries[0].sender ? { ...last, sender: entries[0].sender } : last;
  }
}

export const nativeSubmissionJournal = new NativeSubmissionJournal();
