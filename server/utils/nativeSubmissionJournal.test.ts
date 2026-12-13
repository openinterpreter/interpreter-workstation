import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { NativeSubmissionJournal, parseSubmissionSender, senderHeader, submissionTerminalPhase }
  from './nativeSubmissionJournal';

const thread = '00000000-0000-4000-8000-000000000001';
describe('forward native submission journal', () => {
  test('a successful wrapper without a native turn is never an admitted terminal success', () => {
    expect(submissionTerminalPhase(true, false)).toBe('terminal_no_turn');
    expect(submissionTerminalPhase(false, false)).toBe('terminal_no_turn');
    expect(submissionTerminalPhase(false, true)).toBe('terminal_failure');
    expect(submissionTerminalPhase(true, true)).toBe('terminal_success');
  });
  test('distinguishes the same open error before exclusive claim and during directory durability', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-open-'));
    const directory = path.join(root, 'native-submission-receipts');
    const actualOpen = fs.open;
    let fail: 'receipt' | 'directory' | null = 'receipt';
    const open = spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
      if ((fail === 'receipt' && typeof filename === 'string' && filename.endsWith('.jsonl')) ||
          (fail === 'directory' && filename === directory)) {
        throw Object.assign(new Error('PRIVATE filesystem message'),
          { code: 'ENOENT', syscall: 'open', path: filename });
      }
      return actualOpen(filename, flags, mode);
    });
    try {
      const begin = (id: string) => new NativeSubmissionJournal(root).begin(thread, id);
      const check = async (id: string, stage: string) => {
        const error = await begin(id).catch(error => error);
        expect(error).toMatchObject({ stage, code: 'ENOENT', syscall: 'open',
          message: 'Native submission claim unavailable' });
        expect(error).not.toHaveProperty('path');
        expect(error).not.toHaveProperty('cause');
      };
      await check('failed_receipt_open', 'receipt_open');
      expect(await readdir(directory)).toEqual([]);
      fail = 'directory';
      await check('uncertain_directory_open', 'directory_open');
      expect(await readdir(directory)).toHaveLength(1);
      fail = null;
      expect(await begin('uncertain_directory_open')).toBeNull();
      expect((await begin('independent_input'))?.phase).toBe('received');
    } finally {
      open.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
  test('Windows exclusive receipt survives a directory flush refusal only with exact readback', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-win-claim-'));
    const directory = path.join(root, 'native-submission-receipts');
    const make = () => Object.defineProperty(new NativeSubmissionJournal(root), 'windows', { value: true });
    let fault = 'unsupported', creates = 0;
    const actualOpen = fs.open;
    const open = spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
      if (filename === directory) {
        return {
          sync: async () => {
            throw Object.assign(new Error('directory flush'), {
              code: fault === 'io' ? 'EIO' : 'EPERM', syscall: 'fsync',
            });
          },
          close: async () => {},
        } as unknown as fs.FileHandle;
      }
      if (typeof flags !== 'string') throw Object.assign(new Error('numeric flags'), { code: 'ENOENT' });
      if (flags === 'wx') creates++;
      const handle = await actualOpen(filename, flags, mode);
      if (flags === 'r' && fault === 'mismatch') {
        Object.defineProperty(handle, 'readFile', { value: async () => Buffer.from('other') });
      }
      if (flags === 'wx' && fault === 'file') {
        Object.defineProperty(handle, 'sync', { value: async () => {
          throw Object.assign(new Error('file flush'), { code: 'EPERM', syscall: 'fsync' });
        } });
      }
      return handle;
    });
    try {
      const results = await Promise.all([make().begin(thread, 'race'), make().begin(thread, 'race')]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = results[0] ?? results[1]!;
      expect(await make().lookup(thread, 'race')).toEqual(winner);
      await make().advance(winner, 'turn_started', 'turn1');
      expect((await make().lookup(thread, 'race'))?.turnId).toBe('turn1');
      const [winnerName] = await readdir(directory);
      for (const [failure, stage] of [
        ['io', 'directory_sync'], ['file', 'receipt_sync'], ['mismatch', 'receipt_verify'],
      ]) {
        fault = failure;
        await expect(make().begin(thread, fault)).rejects.toMatchObject({ stage });
        expect(await make().begin(thread, fault)).toBeNull();
      }
      expect(creates).toBe(8);
      fault = 'unsupported';
      await fs.link(path.join(directory, winnerName), path.join(root, 'other-link'));
      await expect(make().lookup(thread, 'race')).rejects.toThrow('Invalid submission receipt');
      await expect(make().advance(winner, 'terminal_failure', 'turn1')).rejects.toThrow('Invalid submission receipt');
    } finally {
      open.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
  test.each(['unterminated', 'empty row', 'whitespace row'])('%s receipt cannot be read or extended', async defect => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-tail-'));
    try {
      const journal = new NativeSubmissionJournal(root);
      const entry = (await journal.begin(thread, 'truncated_tail'))!;
      const directory = path.join(root, 'native-submission-receipts');
      const file = path.join(directory, (await readdir(directory))[0]);
      const raw = await readFile(file, 'utf8');
      expect(raw.endsWith('\n')).toBe(true);
      const damaged = defect === 'unterminated' ? raw.slice(0, -1) : raw + (defect === 'empty row' ? '\n' : ' \t\n');
      await writeFile(file, damaged);
      await expect(journal.advance(entry, 'turn_started', 'turn_1')).rejects.toThrow('Incomplete submission receipt');
      await expect(journal.lookup(thread, 'truncated_tail')).rejects.toThrow('Incomplete submission receipt');
      expect(await readFile(file, 'utf8')).toBe(damaged);
      expect(await journal.begin(thread, 'truncated_tail')).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test('Windows overlapping transitions cannot overwrite a terminal receipt', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-overlap-'));
    const make = () => Object.defineProperty(new NativeSubmissionJournal(root), 'windows', { value: true });
    try {
      const entry = (await make().begin(thread, 'overlap_id'))!;
      const results = await Promise.allSettled([
        make().advance(entry, 'terminal_refused', null, { reason: 'subagent_direct_input_unsupported' }),
        make().advance(entry, 'turn_started', 'turn_1'),
      ]);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
      expect((await make().lookup(thread, 'overlap_id'))?.phase).toBe('terminal_refused');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  for (const change of ['swap', 'refusal', 'rewrite', 'disappear'] as const) {
    test('Windows advance refuses a receipt change without writing: ' + change, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'native-advance-'));
      const journal = Object.defineProperty(new NativeSubmissionJournal(root), 'windows', { value: true });
      const directory = path.join(root, 'native-submission-receipts');
      try {
        const entry = (await journal.begin(thread, 'advance_id'))!;
        const file = path.join(directory, (await readdir(directory))[0]);
        const initial = await readFile(file, 'utf8');
        const replacement = initial.replace(entry.requestId, 'z'.repeat(entry.requestId.length));
        const refused = initial + JSON.stringify({ ...entry, phase: 'terminal_refused',
          reason: 'subagent_direct_input_unsupported' }) + '\n';
        const actualOpen = fs.open;
        let changed = false;
        const open = spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
          if (filename === file && change === 'disappear' && (flags === 'a' || flags === 'r+')) {
            await fs.unlink(file);
            changed = true;
          }
          const handle = await actualOpen(filename, flags, mode);
          if (filename === file && !changed && change !== 'disappear') {
            const read = handle.readFile.bind(handle);
            Object.defineProperty(handle, 'readFile', { value: async (encoding?: BufferEncoding) => {
              const bytes = encoding ? await read(encoding) : await read();
              if (!changed) {
                changed = true;
                if (change === 'swap') await fs.rename(file, path.join(root, 'original'));
                await writeFile(file, change === 'refusal' ? refused : replacement);
              }
              return bytes;
            } });
          }
          return handle;
        });
        try {
          await expect(journal.advance(entry, 'turn_started', 'turn_1')).rejects.toThrow();
        } finally { open.mockRestore(); }
        expect(changed).toBe(true);
        if (change === 'disappear') expect(existsSync(file)).toBe(false);
        else expect(await readFile(file, 'utf8')).toBe(change === 'refusal' ? refused : replacement);
        if (change === 'swap') expect(await readFile(path.join(root, 'original'), 'utf8')).toBe(initial);
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  }
  test('records before acknowledgement, survives restart, rejects concurrent and restarted duplicates', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-'));
    try {
      const journal = new NativeSubmissionJournal(root);
      const [first, duplicate] = await Promise.all([
        journal.begin(thread, 'owner_input_1'), journal.begin(thread, 'owner_input_1'),
      ]);
      expect([first, duplicate].filter(Boolean)).toHaveLength(1);
      const received = first ?? duplicate!;
      expect((await new NativeSubmissionJournal(root).lookup(thread, 'owner_input_1'))?.phase).toBe('received');
      expect(await new NativeSubmissionJournal(root).begin(thread, 'owner_input_1')).toBeNull();
      await journal.advance(received!, 'turn_started', 'turn_1');
      await expect(journal.advance(received!, 'turn_started', 'turn_1')).rejects.toThrow('transition');
      await expect(journal.advance(received!, 'terminal_success', 'turn_other')).rejects.toThrow('transition');
      await journal.advance(received!, 'terminal_failure', 'turn_1');
      await expect(journal.advance(received!, 'terminal_success', 'turn_1')).rejects.toThrow('transition');
      expect((await new NativeSubmissionJournal(root).lookup(thread, 'owner_input_1'))).toMatchObject({
        phase: 'terminal_failure', turnId: 'turn_1', requestId: received!.requestId,
      });
      const files = await readdir(path.join(root, 'native-submission-receipts'));
      expect(files).toHaveLength(1);
      const bytes = await readFile(path.join(root, 'native-submission-receipts', files[0]), 'utf8');
      expect(bytes).not.toMatch(/PRIVATE|message|output|token/);
      expect((await new NativeSubmissionJournal(root).lookup(thread, 'different_input'))).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('records an optional sender on the claim and keeps sender-less receipts readable', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-sender-'));
    try {
      const journal = new NativeSubmissionJournal(root);
      const sender = { computer: 'peer-host', thread: 'origin_1' };
      const claimed = await journal.begin(thread, 'handoff_1', sender);
      expect(claimed).toMatchObject({ phase: 'received', sender });
      await journal.advance(claimed!, 'turn_started', 'turn_1');
      expect(await new NativeSubmissionJournal(root).lookup(thread, 'handoff_1'))
        .toMatchObject({ phase: 'turn_started', turnId: 'turn_1', sender });
      const plain = await journal.begin(thread, 'plain_1');
      expect(plain).not.toHaveProperty('sender');
      expect(await journal.lookup(thread, 'plain_1')).not.toHaveProperty('sender');
      await expect(journal.begin(thread, 'bad_1', { computer: 'Bad Host' })).rejects.toThrow('sender');
      expect(await journal.lookup(thread, 'bad_1')).toBeNull();
      expect(senderHeader(sender)).toBe('[Sender: peer-host thread origin_1]');
      expect(senderHeader({ computer: 'peer-host' })).toBe('[Sender: peer-host]');
      expect(parseSubmissionSender({ computer: 'peer-host', thread: 'origin_1', more: 1 })).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('records a sub-agent refusal as its own terminal phase and keeps older receipts readable', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-refused-'));
    const parent = '00000000-0000-4000-8000-000000000002';
    try {
      const journal = new NativeSubmissionJournal(root);
      const claimed = await journal.begin(thread, 'refused_1', { computer: 'peer-host' });
      await expect(journal.advance(claimed!, 'terminal_refused', null)).rejects.toThrow('refusal');
      await expect(journal.advance(claimed!, 'terminal_no_turn', null,
        { reason: 'subagent_direct_input_unsupported' })).rejects.toThrow('refusal');
      await expect(journal.advance(claimed!, 'terminal_refused', 'turn_1',
        { reason: 'subagent_direct_input_unsupported' })).rejects.toThrow('transition');
      await journal.advance(claimed!, 'terminal_refused', null,
        { reason: 'subagent_direct_input_unsupported', parentThreadId: parent });
      expect(await new NativeSubmissionJournal(root).lookup(thread, 'refused_1')).toMatchObject({
        phase: 'terminal_refused', turnId: null, reason: 'subagent_direct_input_unsupported',
        parentThreadId: parent, sender: { computer: 'peer-host' },
      });
      await expect(journal.advance(claimed!, 'terminal_no_turn', null)).rejects.toThrow('transition');
      const unknownParent = await journal.begin(thread, 'refused_2');
      await journal.advance(unknownParent!, 'terminal_refused', null,
        { reason: 'subagent_direct_input_unsupported', parentThreadId: null });
      expect(await journal.lookup(thread, 'refused_2')).not.toHaveProperty('parentThreadId');

      // A receipt written before the refusal phase existed still parses unchanged.
      const older = await journal.begin(thread, 'older_1');
      await journal.advance(older!, 'terminal_no_turn', null);
      const files = await readdir(path.join(root, 'native-submission-receipts'));
      for (const file of files) {
        const text = await readFile(path.join(root, 'native-submission-receipts', file), 'utf8');
        if (!text.includes('older_1')) continue;
        expect(text).not.toContain('reason');
        expect(text).not.toContain('parentThreadId');
      }
      expect(await journal.lookup(thread, 'older_1')).toMatchObject({ phase: 'terminal_no_turn', turnId: null });
      expect(await journal.lookup(thread, 'older_1')).not.toHaveProperty('reason');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('rejects a refusal reason on any other phase or an unknown reason', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-refused-'));
    try {
      const journal = new NativeSubmissionJournal(root);
      await journal.begin(thread, 'forged_1');
      const [filename] = await readdir(path.join(root, 'native-submission-receipts'));
      const claim = path.join(root, 'native-submission-receipts', filename);
      const received = JSON.parse((await readFile(claim, 'utf8')).trim());
      await writeFile(claim, `${JSON.stringify({ ...received, phase: 'terminal_refused', reason: 'other' })}\n`,
        { flag: 'a' });
      await expect(journal.lookup(thread, 'forged_1')).rejects.toThrow('Invalid submission receipt');
      await journal.begin(thread, 'forged_2');
      const second = (await readdir(path.join(root, 'native-submission-receipts'))).find(name => name !== filename)!;
      const secondClaim = path.join(root, 'native-submission-receipts', second);
      const secondReceived = JSON.parse((await readFile(secondClaim, 'utf8')).trim());
      await writeFile(secondClaim, `${JSON.stringify({ ...secondReceived, phase: 'terminal_no_turn',
        reason: 'subagent_direct_input_unsupported' })}\n`, { flag: 'a' });
      await expect(journal.lookup(thread, 'forged_2')).rejects.toThrow('Invalid submission receipt');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('does not turn an invalid persisted row into verified custody or admit a duplicate', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-'));
    try {
      const journal = new NativeSubmissionJournal(root);
      await journal.begin(thread, 'owned_2');
      await expect(journal.begin(thread, 'owned_2')).resolves.toBeNull();
      await expect(journal.begin('wrong', 'owned_3')).rejects.toThrow();
      const [filename] = await readdir(path.join(root, 'native-submission-receipts'));
      const claim = path.join(root, 'native-submission-receipts', filename);
      const received = JSON.parse((await readFile(claim, 'utf8')).trim());
      await writeFile(claim, `${JSON.stringify({ ...received, phase: 'terminal_success', turnId: 'turn_1' })}\n` +
        `${JSON.stringify({ ...received, phase: 'terminal_failure', turnId: 'turn_1' })}\n`, { flag: 'a' });
      await expect(journal.lookup(thread, 'owned_2')).rejects.toThrow('transition');
      await expect(journal.begin(thread, 'owned_2')).resolves.toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('exclusive claim survives two competing processes and one abnormal receipt does not exhaust other IDs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'native-receipt-process-'));
    try {
      const module = path.join(import.meta.dir, 'nativeSubmissionJournal.ts');
      const script = `import { NativeSubmissionJournal } from ${JSON.stringify(module)};\n` +
        `const result = await new NativeSubmissionJournal(process.argv[1]).begin(${JSON.stringify(thread)}, 'process_race');\n` +
        `process.stdout.write(result ? 'won' : 'duplicate');`;
      const run = () => new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, root], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = ''; let error = '';
        child.stdout.on('data', chunk => { output += String(chunk); });
        child.stderr.on('data', chunk => { error += String(chunk); });
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve(output) : reject(new Error(error)));
      });
      expect((await Promise.all([run(), run()])).sort()).toEqual(['duplicate', 'won']);
      const journal = new NativeSubmissionJournal(root);
      const [filename] = await readdir(path.join(root, 'native-submission-receipts'));
      const claim = path.join(root, 'native-submission-receipts', filename);
      await writeFile(claim, 'x'.repeat(16_385), { flag: 'a' });
      await expect(journal.lookup(thread, 'process_race')).rejects.toThrow();
      expect(await journal.begin(thread, 'process_race')).toBeNull();
      expect((await journal.begin(thread, 'next_unique_input'))?.phase).toBe('received');
      expect((await journal.lookup(thread, 'next_unique_input'))?.phase).toBe('received');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
