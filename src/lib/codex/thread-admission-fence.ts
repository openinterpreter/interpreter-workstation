export class ThreadAdmissionConflict extends Error {
  constructor(readonly reason: 'admission_in_progress' | 'transition_in_progress') {
    super(reason);
    this.name = 'ThreadAdmissionConflict';
  }
}

type TransitionLease = {
  /** Call before a native mutation can be dispatched. Errors alone do not
   * subsequently prove that dispatch did not happen. */
  requireReconciliation(clientUserMessageId?: string): void;
  /** Release the retained fence only after authoritative reconciliation. */
  settle(): void;
};

type SavedAdmissionEvidence = {
  threadId: string;
  clientUserMessageId: string;
  linkage: string;
  nativeMatch: { status: string } | null;
  queuedSubmissionIds: readonly string[];
};

type TransitionOwner = {
  clientUserMessageId?: string;
  releaseTerminalAdmission?: () => boolean;
};

export type ThreadAdmissionLease = {
  /** Escalate before preparing a replacement caller. Other admissions that
   * already own this thread must finish first; none may join until it settles. */
  protectCallerMutation<T>(work: (lease: TransitionLease) => Promise<T>): Promise<T>;
};

/**
 * Same-process admission interlock for a native caller transition. Acquiring
 * either side is synchronous; its caller must acquire before its first
 * asynchronous custody check. The native connection and receipt checks are
 * the responsibility of the transition, not inferred from this local lease.
 */
export class ThreadAdmissionFence {
  private readonly admissions = new Map<string, number>();
  private readonly transitions = new Map<string, TransitionOwner>();

  /** Capture before the bounded exact-ID read. A stale or partial read cannot
   * release a later owner, and a live turn or exact queued input still owns custody. Caller
   * transitions without an input ID have a separate reconciliation contract. */
  observeSavedAdmission(threadId: string, clientUserMessageId: string) {
    const owner = this.transitions.get(threadId);
    if (!owner || owner.clientUserMessageId !== clientUserMessageId) return undefined;
    return (evidence: SavedAdmissionEvidence): boolean => {
      if (this.transitions.get(threadId) !== owner || evidence.threadId !== threadId ||
          evidence.clientUserMessageId !== clientUserMessageId || evidence.linkage !== 'native_user_item' ||
          evidence.queuedSubmissionIds.length !== 0 || !evidence.nativeMatch ||
          !['completed', 'failed', 'interrupted'].includes(evidence.nativeMatch.status)) {
        return false;
      }
      return owner.releaseTerminalAdmission?.() ?? false;
    };
  }

  async admit<T>(threadId: string, work: (lease: ThreadAdmissionLease) => Promise<T>): Promise<T> {
    if (this.transitions.has(threadId)) throw new ThreadAdmissionConflict('transition_in_progress');
    this.admissions.set(threadId, (this.admissions.get(threadId) ?? 0) + 1);
    let open = true;
    try {
      return await work({
        protectCallerMutation: async mutation => {
          if (!open) throw new Error('Admission no longer owns this thread');
          if (this.transitions.has(threadId)) throw new ThreadAdmissionConflict('transition_in_progress');
          if (this.admissions.get(threadId) !== 1) throw new ThreadAdmissionConflict('admission_in_progress');
          return this.ownTransition(threadId, mutation);
        },
      });
    } finally {
      open = false;
      const remaining = (this.admissions.get(threadId) ?? 1) - 1;
      if (remaining === 0) this.admissions.delete(threadId);
      else this.admissions.set(threadId, remaining);
    }
  }

  async transition<T>(threadId: string, work: (lease: TransitionLease) => Promise<T>): Promise<T> {
    if (this.transitions.has(threadId)) throw new ThreadAdmissionConflict('transition_in_progress');
    if (this.admissions.has(threadId)) throw new ThreadAdmissionConflict('admission_in_progress');
    return this.ownTransition(threadId, work);
  }

  private async ownTransition<T>(threadId: string, work: (lease: TransitionLease) => Promise<T>): Promise<T> {
    const owner: TransitionOwner = {};
    this.transitions.set(threadId, owner);
    let running = true;
    let unresolved = false;
    const release = () => {
      if (this.transitions.get(threadId) === owner) this.transitions.delete(threadId);
    };
    owner.releaseTerminalAdmission = () => {
      if (running || !unresolved) return false;
      unresolved = false;
      release();
      return true;
    };
    try {
      return await work({
        requireReconciliation: clientUserMessageId => {
          if (!running) throw new Error('Transition no longer owns dispatch');
          owner.clientUserMessageId = clientUserMessageId;
          unresolved = true;
        },
        settle: () => {
          unresolved = false;
          if (!running) release();
        },
      });
    } finally {
      running = false;
      if (!unresolved) release();
    }
  }
}
