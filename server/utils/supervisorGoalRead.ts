import { isDeepStrictEqual } from 'node:util';
import { verifyGoalDocument } from '../../src/lib/codex/goal-document';
import { type ReportGoalRead, verifyThreadGoalRevision } from '../../src/lib/codex/goal-revision';
import type { getCodexService } from '../../src/lib/codex/service';

type Reader = Pick<ReturnType<typeof getCodexService>,
  'getThreadGoalWithRevision' | 'getThreadGoalDocument'>;

type NativeGoal = NonNullable<Awaited<ReturnType<Reader['getThreadGoalWithRevision']>>['goal']>;

/** A managed receipt exposes only the supported Goal fields, not native extras. */
function projectGoal(goal: NativeGoal): NativeGoal {
  const { threadId, objective, status, tokenBudget, tokensUsed, timeUsedSeconds,
    createdAt, updatedAt } = goal;
  if (typeof objective !== 'string' || !objective.trim() ||
      (tokenBudget !== null && (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1)) ||
      [tokensUsed, timeUsedSeconds, createdAt, updatedAt]
        .some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw Error('Goal read unavailable.');
  }
  return { threadId, objective, status, tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt };
}

function stableFields(goal: NativeGoal | null) {
  if (goal === null) return null;
  const { threadId, status, objective, tokenBudget, createdAt } = projectGoal(goal);
  return { threadId, status, objective, tokenBudget, createdAt };
}

/** Bind complete managed mission bytes to the same native Goal revision on
 * either side of the document read. A deadline does not cancel the native RPC. */
export async function readStableSupervisorGoal(reader: Reader, threadId: string,
  maxWaitMs = 3_000, scope?: { sameOwner: () => boolean; report?: ReportGoalRead }) {
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 3_000) {
    throw Error('Goal read unavailable.');
  }
  // The authenticated peer snapshot shares a single owner and cutoff.
  // Other callers retain their existing per-read budgets.
  const expiresAt = scope ? performance.now() + maxWaitMs : Infinity;
  let expired = false;
  const failed: ReportGoalRead | undefined = scope?.report && (stage => {
    try {
      if (!expired && scope.sameOwner()) scope.report?.(stage);
    } catch { /* Diagnostics must never prevent a timeout or expose a thrown value. */ }
  });
  const remaining = () => {
    const budget = Math.min(maxWaitMs, Math.ceil(expiresAt - performance.now()));
    if (expired || budget < 1 || (scope && !scope.sameOwner())) throw Error('Goal read unavailable.');
    return budget;
  };
  const readRevision = () => reader.getThreadGoalWithRevision(threadId, remaining(), expiresAt, failed);
  const first = await readRevision();
  remaining();
  verifyThreadGoalRevision(first.goal, first.revision, threadId);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let document: Awaited<ReturnType<Reader['getThreadGoalDocument']>>;
  try {
    const waitMs = remaining();
    document = await Promise.race([
      reader.getThreadGoalDocument(threadId, failed),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          failed?.('document_deadline');
          expired = true;
          reject(Error('Goal read unavailable.'));
        }, waitMs);
      }),
    ]);
  } finally { if (deadline) clearTimeout(deadline); }
  const last = await readRevision();
  remaining();
  verifyThreadGoalRevision(last.goal, last.revision, threadId);
  const fields = (goal: NativeGoal | null) => {
    try { return stableFields(goal); }
    catch (error) {
      failed?.('projection');
      throw error;
    }
  };
  const expected = fields(first.goal);
  if (!isDeepStrictEqual(first.revision, last.revision) ||
      !isDeepStrictEqual(expected, fields(last.goal)) ||
      !isDeepStrictEqual(expected, fields(document.goal)) ||
      (first.goal === null && document.document !== null) ||
      // An objective change advances the mission revision without writing a
      // document, so a Goal may have none, or one from an earlier revision.
      // A document can never be newer than the Goal it belongs to.
      (first.goal !== null && document.document !== null &&
        document.document.missionRevision > (first.revision?.missionRevision ?? -1))) {
    failed?.('snapshot_check');
    throw Error('Goal read unavailable.');
  }
  verifyGoalDocument(threadId, document.document, document.content);
  remaining();
  return { goal: last.goal === null ? null : projectGoal(last.goal),
    revision: last.revision, document: document.document ? {
    content: document.content!, sha256: document.document.sha256,
    byteLength: document.document.byteLength,
    missionRevision: document.document.missionRevision,
  } : null };
}
