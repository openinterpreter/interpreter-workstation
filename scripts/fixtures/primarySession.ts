import type { EventEmitter } from 'node:events';

// Every subscription counts, including a reload that disappears before the
// next state request. A later valid-looking suffix cannot repair a bad run.
const stages = [
  'A:open', 'A:observed', 'B:open', 'B:observed',
  'A:restore', 'A:restored', 'A:revoked', 'B:restore', 'B:restored',
] as const;

export class PrimarySequence {
  private index = 0;

  record(stage: typeof stages[number]) {
    if (this.index < 0 || stages[this.index] !== stage) {
      this.index = -1;
      return false;
    }
    this.index++;
    return true;
  }

  complete() { return this.index === stages.length; }
}

type Start = (
  deliver: (input: string) => void,
  cleanup: Array<() => Promise<void>>,
) => Promise<() => boolean>;

// The same shutdown boundary covers simulator startup, asynchronous claims,
// listener drain, final pasteboard clear and temporary state removal.
export async function runPrimarySession(
  start: Start, paste: (input: string) => boolean, ready: () => void,
  signals: EventEmitter = process, timeoutMs = 600_000,
) {
  const cleanup: Array<() => Promise<void>> = [];
  let stopping = false;
  let failed = false;
  let pasted = false;
  let complete: (() => boolean) | undefined;
  let wake!: () => void;
  const stopped = new Promise<void>(resolve => { wake = resolve; });
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!complete?.()) failed = true;
    wake();
  };
  const abort = () => { failed = true; stop(); };
  const deliver = (input: string) => {
    if (stopping) return;
    // A failed copy might still have reached the pasteboard.
    if (input) pasted = true;
    try {
      if (!paste(input)) abort();
      else pasted = !!input;
    } catch { abort(); }
  };
  signals.on('SIGINT', stop);
  signals.on('SIGTERM', stop);
  const timer = setTimeout(abort, timeoutMs);
  try {
    complete = await start(deliver, cleanup);
    if (!stopping) ready();
    await stopped;
  } finally {
    stopping = true;
    clearTimeout(timer);
    try {
      for (const close of cleanup.reverse()) {
        try { await close(); } catch { failed = true; }
      }
      if (pasted && !paste('')) failed = true;
    } finally {
      signals.off('SIGINT', stop);
      signals.off('SIGTERM', stop);
    }
  }
  // An extra stream accepted during drain invalidates even a completed run.
  if (failed || !complete()) throw Error('Incomplete Primary fixture');
}
