import { createHash } from 'node:crypto';
import fs, { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { TextQueuePorts } from './addressedTextQueue';

type Row = Parameters<TextQueuePorts['write']>[0];
const digest = (data: string) => createHash('sha256').update(data).digest('hex');

function syncDirectory(root: string) {
  const fd = openSync(root, 'r');
  try { fs.fsyncSync(fd); } finally { closeSync(fd); }
}

// One trusted, private local directory, one writer. A reply and its original
// addressing evidence commit in the same revision. The checksum detects torn
// or corrupt records; it does not authenticate the owner of this directory.
export function addressedTextStore(root: string, exchange: string, mode: 'create' | 'reopen') {
  const dir = lstatSync(root);
  if (!isAbsolute(root) || !dir.isDirectory() || (dir.mode & 0o077) ||
      dir.uid !== process.getuid?.() || !/^[A-Za-z0-9_-]{1,128}$/.test(exchange)) {
    throw new Error('Expected a private exchange directory and server ID');
  }
  const file = join(root, digest(exchange) + '.json');
  const pending = file + '.pending';
  let initializing = mode === 'create';
  // A prior writer may have renamed the file but failed its durability
  // barrier. Never resume from that visible revision until the sync succeeds.
  if (mode === 'reopen') syncDirectory(root);

  function committed(): Row | undefined {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (initializing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== dir.uid || stat.nlink !== 1 || (stat.mode & 0o077) ||
          stat.size > 65536 || initializing) throw new Error('Unexpected exchange file');
      const { data, checksum } = JSON.parse(readFileSync(fd, 'utf8'));
      if (typeof data !== 'string' || checksum !== digest(data)) throw new Error('Damaged exchange');
      const row: Row = JSON.parse(data);
      if (row.binding.exchange !== exchange || !Number.isSafeInteger(row.revision) ||
          row.revision < 1 || !row.state.phase) throw new Error('Invalid exchange');
      return row;
    } finally { closeSync(fd); }
  }

  function read() {
    if (lstatSync(pending, { throwIfNoEntry: false })) throw new Error('Unresolved exchange write');
    return committed();
  }

  function write(row: Row) {
    // Exclusive staging serializes the compare-and-replace. Never recover
    // automatically from an interrupted writer or initialize on reopen.
    const fd = openSync(pending, 'wx', 0o600);
    let replaced = false;
    try {
      try {
        if (row.binding.exchange !== exchange || row.revision !== (committed()?.revision ?? 0) + 1) {
          throw new Error('Stale exchange');
        }
        const data = JSON.stringify(row);
        writeFileSync(fd, JSON.stringify({ data, checksum: digest(data) }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(pending, file);
      replaced = true;
      initializing = false;
      syncDirectory(root);
    } finally {
      if (!replaced) unlinkSync(pending);
    }
  }
  return { read, write };
}
