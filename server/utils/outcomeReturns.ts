import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getInterpreterAppDataDir } from '../configStore';
import { parseSubmissionSender, SUBMISSION_ID, type SubmissionSender } from './nativeSubmissionJournal';

export type OutcomeReturnStatus = 'watching' | 'pending' | 'delivered' | 'failed';
export type TurnOutcome = 'completed' | 'failed' | 'interrupted';
export type TerminalOutcome = TurnOutcome | 'usageLimited';
export type CreatedTurnOutcome = TerminalOutcome | 'unknown';
/** How an input entered its turn: it started the turn, it was steered into
 * the running turn, or that is not known (its item was not found, or the
 * entry was recorded without the ID of its item). */
export type InputAdmission = 'started' | 'steered' | 'unknown';
/** What an outcome's summary is: the last assistant text that followed this
 * input before the next input of the turn (`own_reply`); the turn's final
 * assistant text, only on an outcome that was already stored as pending
 * before inputs had their own outcome (`turn_reply`); a fixed sentence saying
 * the agent did not reply to this input separately (`no_separate_reply`); or a
 * fixed sentence saying the reply could not be determined, which is all an
 * entry recorded without its item ID can report (`unknown`). */
export type OutcomeReply = 'own_reply' | 'turn_reply' | 'no_separate_reply' | 'unknown';
export const NO_SEPARATE_REPLY_SUMMARY = 'The agent gave no separate reply to this input before the next input ' +
  'reached the same turn or the turn ended.';
export const UNKNOWN_REPLY_SUMMARY = 'The reply to this input could not be determined from its turn.';
/** What a resolved return means for the assigned work, from structured turn
 * data only (outcome, error category, and whether an `agentMessage` item
 * followed the input's user message item), never from message text:
 * `delivered` (the input's part of a completed or interrupted turn holds an
 * assistant message), `closed_unanswered` (the turn completed or was
 * interrupted and its part holds none), `failed`, `usage_limited`, or
 * `unknown` (the input or the turn could not be identified). */
export type OutcomeResult = 'delivered' | 'closed_unanswered' | 'failed' | 'usage_limited' | 'unknown';
const RESULTS: readonly OutcomeResult[] = ['delivered', 'closed_unanswered', 'failed', 'usage_limited', 'unknown'];
/** `answered` is null when the input's part of the turn is not known. */
export function outcomeResult(outcome: CreatedTurnOutcome, answered: boolean | null): OutcomeResult {
  if (outcome === 'usageLimited') return 'usage_limited';
  if (outcome === 'failed') return 'failed';
  if (outcome === 'unknown' || answered === null) return 'unknown';
  return answered ? 'delivered' : 'closed_unanswered';
}
/** Most earlier inputs a coalesced return names individually. */
export const COALESCED_ACTIONABLE_LIMIT = 50;
/** An earlier input of the same sender and turn whose own result needs
 * follow-through (anything but `delivered`), named in the coalesced return. */
export type CoalescedInput = { id: string; clientUserMessageId: string; outcome: TerminalOutcome;
  result: OutcomeResult };
/** Kept on the one return sent for a sender's several inputs in one turn. */
export type CoalescedReturn = {
  count: number; firstClientUserMessageId: string; latestClientUserMessageId: string;
  actionable: CoalescedInput[]; more: number;
};
const replyAnswered = (reply: OutcomeReply): boolean | null =>
  reply === 'own_reply' || reply === 'turn_reply' ? true : reply === 'no_separate_reply' ? false : null;
export type OutcomeReturn = {
  /** Always absent on turn outcomes, which keeps the stored format unchanged. */
  kind?: undefined;
  id: string;
  threadId: string;
  turnId: string;
  sender: SubmissionSender;
  clientUserMessageId: string;
  /** Client ID of the input's user message item in the turn; absent on
   * entries recorded without it. */
  inputClientId?: string;
  /** `coalesced` only with `coalescedInto`: the entry has no delivery of its
   * own, and its effective status is its carrier's (see `list`). */
  status: OutcomeReturnStatus | 'coalesced';
  /** `usageLimited` only from the turn's structured error, never its text. */
  outcome?: TerminalOutcome;
  /** Set with the outcome; absent on entries resolved by earlier releases. */
  admission?: InputAdmission;
  reply?: OutcomeReply;
  /** Set with the outcome; absent on entries resolved by earlier releases. */
  result?: OutcomeResult;
  /** Delivery of the one unanswered notice of a `closed_unanswered` return. */
  notice?: UnansweredNotice;
  /** The return of a later input of the same sender and turn that is sent
   * in place of this one (its carrier); set with status `coalesced`. The entry
   * keeps its own outcome, reply, result and summary. */
  coalescedInto?: string;
  /** On the return sent for several inputs of one sender in one turn. */
  coalesced?: CoalescedReturn;
  summary?: string;
  /** Written before the first send of this return; from then on it is never
   * grouped into a later carrier (see `sendStarted`). */
  sendStartedAt?: string;
  attempts: number;
  nextAttemptAt?: string;
  createdAt: string;
  updatedAt: string;
};
export type GoalNoticeStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
/** Fixed vocabulary for why a Goal changed; never free text. */
export type GoalNoticeReason = 'turn_error' | 'model_capacity_exhausted' | 'capacity_retry_pending' |
  'usage_limit' | 'budget_limit' | 'changed_during_turn' | 'changed_outside_turn' | 'unknown' |
  'resumed_on_input' | 'resume_bound_reached' | 'resume_result_unconfirmed' | 'resume_custody_unknown' |
  'capacity_resume_not_submitted';
/** Why the native custody of an admitted input's turn stayed unknown. */
export type GoalNoticeCustodyFailure = 'read_failed' | 'unreadable';
/** Reason of the one transient notice for a block the automatic capacity
 * resume is about to retry; the block's outcome is reported after it. */
export const CAPACITY_RETRY_PENDING = 'capacity_retry_pending';
/** A Goal status change reported to the agent that assigned the Goal. Status
 * words, timestamps, native identity and a reason only: never the objective
 * or message text. */
export type GoalNotice = {
  status: GoalNoticeStatus;
  previousStatus?: GoalNoticeStatus;
  reason: GoalNoticeReason;
  /** The native Goal's creation and update times; they identify the Goal and this change. */
  createdAt: number;
  updatedAt: number;
  /** The native Goal's identity and revisions, when the runtime reported them. */
  goalId?: string;
  missionRevision?: number;
  lifecycleRevision?: number;
  /** Hash of an admitted input. Replayed bounded refusals dedupe by native Goal revision instead. */
  inputId?: string;
  /** `resume_custody_unknown` only: the failure class and the custody reads made. */
  custodyFailure?: GoalNoticeCustodyFailure;
  custodyAttempts?: number;
};
/** Why a Goal has no agent to tell: no sender of its thread named a thread,
 * or several did and none is known to have assigned it. */
export type GoalUnroutedReason = 'no_assigner' | 'ambiguous_assigner';
/** The immutable recipient of one Goal's notices. A native ID disambiguates
 * Goals created during the same second; older persisted records lack it. */
export type GoalAssigner = { threadId: string; goalCreatedAt: number; goalId?: string } & (
  { sender: SubmissionSender; source: 'turn' | 'sole_sender' } | { unrouted: GoalUnroutedReason });
type GoalNoticeReturnBase = {
  kind: 'goal';
  id: string;
  threadId: string;
  goal: GoalNotice;
  attempts: number;
  nextAttemptAt?: string;
  createdAt: string;
  updatedAt: string;
};
/** A first-turn notification carries identifiers only, never assistant text. */
export type CreatedTurnReturn = {
  kind: 'created_turn'; origin: 'create'; id: string; threadId: string; turnId: string | null;
  sender: SubmissionSender; clientUserMessageId: string; status: OutcomeReturnStatus;
  outcome?: CreatedTurnOutcome; lastAgentMessageItemId?: string | null; result?: OutcomeResult;
  notice?: UnansweredNotice; attempts: number; nextAttemptAt?: string; createdAt: string; updatedAt: string;
};
/** Delivery state of the one notice to an assigner that the assigned turn
 * closed (completed or interrupted) with no assistant message for the
 * assignment. It is kept on its return, set in the same write that classifies
 * the return, so it never needs a free slot of its own and cannot be lost to
 * a full store. Its payload has identifiers and fixed words only; it never
 * re-sends the assignment and never counts as a reply. */
export type UnansweredNotice = {
  status: Exclude<OutcomeReturnStatus, 'watching'>; attempts: number; nextAttemptAt?: string; updatedAt: string;
};
/** A stored Goal notice, delivered by the same command as turn outcomes. An
 * unrouted notice is kept for visibility and never delivered. */
export type GoalNoticeReturn = GoalNoticeReturnBase & (
  { sender: SubmissionSender; unrouted?: undefined; status: Exclude<OutcomeReturnStatus, 'watching'> } |
  { sender?: undefined; unrouted: GoalUnroutedReason; status: 'unrouted' });
type StoredEntry = OutcomeReturn | GoalNoticeReturn | CreatedTurnReturn;
/** What the visibility route exposes: never the summary text. A coalesced
 * entry is listed with its carrier's status. */
export type OutcomeReturnView = (Omit<Pick<OutcomeReturn, 'id' | 'threadId' | 'turnId' | 'sender' | 'status' |
  'clientUserMessageId' | 'outcome' | 'admission' | 'reply' | 'result' | 'notice' | 'coalescedInto' |
  'coalesced' | 'attempts' | 'nextAttemptAt' | 'updatedAt'>, 'status'> & { status: OutcomeReturnStatus }) |
  Pick<CreatedTurnReturn, 'kind' | 'origin' | 'id' | 'threadId' | 'turnId' | 'sender' | 'status' |
    'outcome' | 'lastAgentMessageItemId' | 'result' | 'notice' | 'attempts' | 'nextAttemptAt' | 'updatedAt'> |
  (Pick<GoalNoticeReturnBase, 'kind' | 'id' | 'threadId' | 'goal' | 'attempts' | 'nextAttemptAt' | 'updatedAt'> &
    ({ sender: SubmissionSender; status: Exclude<OutcomeReturnStatus, 'watching'> } |
      { unrouted: GoalUnroutedReason; status: 'unrouted' }));
/** The single JSON object written to the configured command's standard input. */
export type OutcomeReturnPayload = {
  version: 1;
  kind: 'turn';
  id: string;
  to: SubmissionSender;
  from: { threadId: string; turnId: string };
  clientUserMessageId: string;
  outcome: TerminalOutcome;
  admission: InputAdmission;
  reply: OutcomeReply;
  summary: string;
  /** Only when several inputs of this sender reached the turn: this return
   * stands for all of them, and each earlier one gets no return of its own. */
  coalesced?: CoalescedReturn;
} | {
  version: 1; kind: 'created_turn'; origin: 'create'; id: string; to: SubmissionSender;
  from: { threadId: string; turnId?: string }; clientUserMessageId: string;
  outcome: CreatedTurnOutcome;
} | {
  version: 1; kind: 'unanswered'; id: string; returnId: string; to: SubmissionSender;
  from: { threadId: string; turnId: string }; clientUserMessageId: string;
  outcome: 'completed' | 'interrupted'; summary: string;
} | {
  version: 1;
  kind: 'goal';
  id: string;
  to: SubmissionSender;
  from: { threadId: string };
  goal: GoalNotice;
  /** A fixed-template sentence built from the fields above, for receivers
   * that deliver an unknown kind as a plain message. */
  summary: string;
};

export const OUTCOME_SUMMARY_LIMIT = 3000;
export const OUTCOME_RETURN_LIMIT = 500;
export const OUTCOME_MAX_ATTEMPTS = 40;
/** Goal assigner records kept; the oldest is dropped first. */
export const GOAL_ASSIGNER_LIMIT = 500;
/** A definite non-admission, not a delivery entry. One settled change per
 * thread. The token fences late reads against replacement or cancellation. */
export type GoalRefusal = {
  token: string; threadId: string; sender: SubmissionSender; perRecipient: boolean;
  notice: GoalNotice & { goalId: string; missionRevision: number; lifecycleRevision: number };
};
export type GoalRecordOptions = {
  perRecipient?: boolean;
  retainOnFull?: boolean;
  recovery?: { token: string; current(): boolean; successor?: boolean };
};

/** A new native observation, never a timestamp-only refresh of the refusal. */
export function supersedesGoalRefusal(old: GoalRefusal['notice'], goal: GoalNotice): boolean {
  if (!goal.goalId || goal.missionRevision === undefined || goal.lifecycleRevision === undefined ||
      goal.inputId !== undefined) return false;
  return goal.goalId !== old.goalId ? goal.createdAt >= old.createdAt :
    goal.createdAt === old.createdAt && goal.status !== old.status &&
    goal.lifecycleRevision > old.lifecycleRevision && goal.missionRevision >= old.missionRevision;
}
/**
 * No release could bind a Goal assigner before this time (seconds; the
 * binding was introduced in fdbb9b11 on 2026-11-21, less three days of
 * margin). A record without a Goal ID for a Goal created earlier was
 * therefore bound after the Goal's creation second had ended. The runtime
 * keeps one Goal per thread at a time, so after that second at most one
 * Goal with that creation time can ever be current: the record's Goal is
 * the only Goal with that creation time that any later observation, with or
 * without an ID, can show. For a Goal created at or after this time the
 * record may have been bound within the creation second to a Goal that was
 * replaced in the same second, so it is never attributed to a Goal ID.
 */
export const LEGACY_ASSIGNER_PROOF_BEFORE = Date.parse('2026-11-18T00:00:00Z') / 1000;
/**
 * A Goal without a record is bound from its thread's senders only when it is
 * first seen within this many seconds of its creation. A binding is sound
 * only when made from the turn that created the Goal: the runtime notifies a
 * Goal as it is created, and a server that was down reads it at startup after
 * three minutes. Fifteen minutes covers that with margin; a Goal first seen
 * later (created while this server was down, or its record evicted) would be
 * bound from whoever wrote to the thread since, so it stays unresolved.
 */
export const GOAL_ASSIGNER_BIND_WINDOW_S = 15 * 60;
const COMMAND_TIMEOUT_MS = 120_000;
const TICK_MS = 5_000;
const RECONCILE_TIMEOUT_MS = 10_000;
/** Re-check of watched turns whose end was not observed. */
const RECHECK_MS = 60_000;
export const CREATED_WATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RECENTLY_ENDED_LIMIT = 64;
/** Saved reads of a turn that may lag its live final text before one is accepted. */
const EARLY_READ_LIMIT = 3;
const STATUSES: OutcomeReturnStatus[] = ['watching', 'pending', 'delivered', 'failed'];
const OUTCOMES: TurnOutcome[] = ['completed', 'failed', 'interrupted'];
const ADMISSIONS: readonly InputAdmission[] = ['started', 'steered', 'unknown'];
const REPLIES: readonly OutcomeReply[] = ['own_reply', 'turn_reply', 'no_separate_reply', 'unknown'];
export const GOAL_NOTICE_STATUSES: readonly GoalNoticeStatus[] =
  ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'];
const GOAL_NOTICE_REASONS: readonly GoalNoticeReason[] = ['turn_error', 'model_capacity_exhausted',
  CAPACITY_RETRY_PENDING, 'usage_limit', 'budget_limit', 'changed_during_turn', 'changed_outside_turn',
  'unknown', 'resumed_on_input', 'resume_bound_reached', 'resume_result_unconfirmed', 'resume_custody_unknown',
  'capacity_resume_not_submitted'];
const GOAL_NOTICE_CUSTODY_FAILURES: readonly GoalNoticeCustodyFailure[] = ['read_failed', 'unreadable'];
const GOAL_UNROUTED_REASONS: readonly GoalUnroutedReason[] = ['no_assigner', 'ambiguous_assigner'];
const GOAL_ASSIGNER_SOURCES: readonly string[] = ['turn', 'sole_sender'];
const GOAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const GOAL_NOTICE_KEYS = ['status', 'previousStatus', 'reason', 'createdAt', 'updatedAt', 'goalId',
  'missionRevision', 'lifecycleRevision', 'inputId', 'custodyFailure', 'custodyAttempts'];

/** Stable delivery ID of one turn's outcome for one sender's input: every
 * input that started or steered the turn gets its own return. */
export function outcomeReturnId(threadId: string, turnId: string, clientUserMessageId: string): string {
  return createHash('sha256').update(`${threadId}:${turnId}:${clientUserMessageId}`).digest('hex');
}
export function createdTurnReturnId(threadId: string, turnId: string | null,
  clientUserMessageId: string): string {
  return createHash('sha256').update(JSON.stringify(['create', threadId, turnId, clientUserMessageId])).digest('hex');
}
/** Stable delivery ID of the one unanswered notice of a return. */
export function unansweredNoticeId(returnId: string): string {
  return createHash('sha256').update(JSON.stringify(['unanswered-v1', returnId])).digest('hex');
}
/** The fixed sentence of an unanswered notice: IDs and fixed words only. */
export function unansweredNoticeSummary(notice: { returnId: string; threadId: string; turnId: string;
  clientUserMessageId: string; outcome: 'completed' | 'interrupted' }): string {
  return `Return ${notice.returnId}: assignee thread ${notice.threadId} turn ${notice.turnId} ` +
    `(${notice.outcome}) closed without an answer to the assignment ${notice.clientUserMessageId}. ` +
    'It was not re-sent and is not counted as delivered; reconcile this specific outstanding result ' +
    'with the owner of that thread.';
}
/** Only the native saved item ID, never the synthetic subagent UI ID. */
export function lastAgentMessageItemId(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index] as { type?: unknown; id?: unknown } | null;
    if (item?.type === 'agentMessage') {
      return typeof item.id === 'string' && SUBMISSION_ID.test(item.id) ? item.id : null;
    }
  }
  return null;
}
/** The ID of a turn's return as written before each input had its own. An
 * entry carried over from `outcome-returns.json` keeps it, so its delivery ID
 * never changes. */
export function earlierOutcomeReturnId(threadId: string, turnId: string): string {
  return createHash('sha256').update(`${threadId}:${turnId}`).digest('hex');
}
const turnKey = (threadId: string, turnId: string) => JSON.stringify([threadId, turnId]);

type GoalNoticeIdFields = Pick<GoalNotice, 'status' | 'createdAt' | 'updatedAt' | 'inputId' | 'goalId' |
  'missionRevision' | 'lifecycleRevision'> & { reason?: GoalNoticeReason };

function exactCapacityUnconfirmed(goal: GoalNoticeIdFields): boolean {
  return goal.reason === 'resume_result_unconfirmed' && goal.inputId === undefined && goal.status === 'blocked' &&
    goal.goalId !== undefined && Number.isSafeInteger(goal.missionRevision) && Number.isSafeInteger(goal.lifecycleRevision);
}

/** Stable delivery ID of one Goal change: the thread, the Goal (its creation
 * time), the new status and the Goal's update time of that change. The
 * transient notice of a pending automatic resume has its own ID, so the
 * block's later outcome is a separate notice even with the same times. */
export function goalNoticeId(threadId: string, goal: GoalNoticeIdFields): string {
  if ((goal.reason === 'resume_bound_reached' || goal.reason === 'capacity_resume_not_submitted' ||
      exactCapacityUnconfirmed(goal)) &&
      goal.goalId !== undefined &&
      Number.isInteger(goal.missionRevision) && Number.isInteger(goal.lifecycleRevision)) {
    return createHash('sha256').update(JSON.stringify(['goal-bound-revision-v1', threadId, goal.goalId,
      goal.missionRevision, goal.lifecycleRevision, goal.status, goal.reason])).digest('hex');
  }
  return timedGoalNoticeId(threadId, goal);
}

function timedGoalNoticeId(threadId: string, goal: GoalNoticeIdFields): string {
  const transient = goal.reason === CAPACITY_RETRY_PENDING ? `:${CAPACITY_RETRY_PENDING}` :
    goal.inputId ? `:${goal.reason}:${goal.inputId}` : '';
  const identity = goal.goalId ? `:${goal.goalId}` : '';
  return createHash('sha256').update(`goal:${threadId}:${goal.createdAt}:${goal.status}:${goal.updatedAt}${transient}${identity}`)
    .digest('hex');
}

/** Read-only compatibility for notices persisted before native Goal IDs and
 * bounded-revision recipient IDs were incorporated into delivery IDs. */
function legacyGoalNoticeId(threadId: string,
  goal: Pick<GoalNotice, 'status' | 'createdAt' | 'updatedAt' | 'inputId'> & { reason?: GoalNoticeReason }): string {
  const transient = goal.reason === CAPACITY_RETRY_PENDING ? `:${CAPACITY_RETRY_PENDING}` :
    goal.inputId ? `:${goal.reason}:${goal.inputId}` : '';
  return createHash('sha256').update(`goal:${threadId}:${goal.createdAt}:${goal.status}:${goal.updatedAt}${transient}`)
    .digest('hex');
}

function sameBoundRevision(a: GoalNotice, b: GoalNotice): boolean {
  return ((a.reason === 'resume_bound_reached' && b.reason === 'resume_bound_reached') ||
      (exactCapacityUnconfirmed(a) && exactCapacityUnconfirmed(b))) &&
    a.goalId !== undefined && a.goalId === b.goalId && a.status === b.status &&
    a.missionRevision !== undefined && a.missionRevision === b.missionRevision &&
    a.lifecycleRevision !== undefined && a.lifecycleRevision === b.lifecycleRevision;
}

function sameGoalRecipient(entry: GoalNoticeReturn, route: { sender: SubmissionSender } |
  { unrouted: GoalUnroutedReason }): boolean {
  if ('sender' in route) return entry.sender?.computer === route.sender.computer &&
    (entry.sender.thread ?? null) === (route.sender.thread ?? null);
  return entry.status === 'unrouted' && entry.unrouted === route.unrouted;
}

function recipientGoalNoticeId(baseId: string, sender: SubmissionSender): string {
  return createHash('sha256').update(`${baseId}:${JSON.stringify([sender.computer,
    sender.thread ?? null])}`).digest('hex');
}

function unroutedBoundNoticeId(baseId: string, reason: GoalUnroutedReason): string {
  return createHash('sha256').update(JSON.stringify(['goal-bound-unrouted-v1', baseId, reason])).digest('hex');
}

const GOAL_STATUS_WORDS: Record<GoalNoticeStatus, string> = { active: 'active again', paused: 'paused',
  blocked: 'blocked', usageLimited: 'stopped by a usage limit', budgetLimited: 'stopped by its token budget',
  complete: 'complete' };

/** The plain sentence a receiver can deliver for a Goal notice. Built only
 * from status words, IDs and revisions. */
export function goalNoticeSummary(threadId: string, goal: GoalNotice): string {
  if (goal.reason === 'resume_custody_unknown') {
    return `Goal on thread ${threadId} was NOT resumed for input ${goal.inputId ?? 'unknown'}: ` +
      `native custody of its turn stayed unknown (${goal.custodyFailure ?? 'unreadable'}) after ` +
      `${goal.custodyAttempts ?? 0} attempts; the input itself was delivered` +
      (goal.goalId ? ` (goal ${goal.goalId}, status ${goal.status}).` : ` (status ${goal.status}).`);
  }
  if (goal.reason === 'resume_result_unconfirmed') {
    return `Goal resume on thread ${threadId} has an unconfirmed result` +
      (goal.goalId ? ` (goal ${goal.goalId}).` : '.');
  }
  if (goal.reason === 'capacity_resume_not_submitted') {
    return `Automatic capacity resume on thread ${threadId} was not submitted because the recovery journal could not be saved` +
      (goal.goalId ? ` (goal ${goal.goalId}).` : '.');
  }
  const previous = goal.previousStatus ? `, previously ${goal.previousStatus}` : '';
  const identity = [goal.goalId !== undefined && `goal ${goal.goalId}`,
    goal.missionRevision !== undefined && `mission revision ${goal.missionRevision}`,
    goal.lifecycleRevision !== undefined && `lifecycle revision ${goal.lifecycleRevision}`].filter(Boolean).join(', ');
  return `Goal on thread ${threadId} is ${GOAL_STATUS_WORDS[goal.status]} (status ${goal.status}${previous}; ` +
    `reason ${goal.reason}${identity ? `; ${identity}` : ''}).`;
}

const validRevision = (value: unknown) => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);

function validGoalNotice(value: unknown): value is GoalNotice {
  const goal = value as GoalNotice;
  return !!goal && typeof goal === 'object' && GOAL_NOTICE_STATUSES.includes(goal.status) &&
    (goal.previousStatus === undefined || GOAL_NOTICE_STATUSES.includes(goal.previousStatus)) &&
    GOAL_NOTICE_REASONS.includes(goal.reason) && Number.isFinite(goal.createdAt) &&
    Number.isFinite(goal.updatedAt) &&
    (goal.goalId === undefined || (typeof goal.goalId === 'string' && GOAL_ID.test(goal.goalId))) &&
    validRevision(goal.missionRevision) && validRevision(goal.lifecycleRevision) &&
    (goal.inputId === undefined || /^[0-9a-f]{64}$/.test(goal.inputId)) &&
    (goal.custodyFailure === undefined || GOAL_NOTICE_CUSTODY_FAILURES.includes(goal.custodyFailure)) &&
    (goal.custodyAttempts === undefined || (Number.isSafeInteger(goal.custodyAttempts) && goal.custodyAttempts > 0)) &&
    (goal.reason === 'resume_custody_unknown') === (goal.custodyFailure !== undefined) &&
    (goal.reason === 'resume_custody_unknown') === (goal.custodyAttempts !== undefined) &&
    (goal.reason !== 'resume_custody_unknown' || goal.inputId !== undefined) &&
    (goal.reason !== 'capacity_resume_not_submitted' ||
      (goal.status === 'blocked' && goal.goalId !== undefined && goal.inputId === undefined &&
        goal.missionRevision !== undefined && goal.lifecycleRevision !== undefined)) &&
    Object.keys(goal).every(key => GOAL_NOTICE_KEYS.includes(key));
}

function validGoalRefusal(value: unknown): value is GoalRefusal {
  const row = value as GoalRefusal;
  if (!row || typeof row !== 'object' || Object.keys(row).sort().join() !== 'notice,perRecipient,sender,threadId,token' ||
      typeof row.token !== 'string' || !GOAL_ID.test(row.token) || typeof row.threadId !== 'string' ||
      !SUBMISSION_ID.test(row.threadId) || !parseSubmissionSender(row.sender)?.thread ||
      typeof row.perRecipient !== 'boolean' || !validGoalNotice(row.notice)) return false;
  const n = row.notice;
  return !!n.goalId && n.missionRevision !== undefined && n.lifecycleRevision !== undefined &&
    n.inputId === undefined && (n.status === 'complete' || n.status === 'blocked') &&
    (!row.perRecipient || n.status === 'blocked') &&
    (['turn_error', 'changed_during_turn', 'changed_outside_turn', 'unknown'].includes(n.reason) ||
      (n.status === 'blocked' && ['model_capacity_exhausted', 'resume_result_unconfirmed',
        'capacity_resume_not_submitted'].includes(n.reason)));
}

function validGoalAssigner(value: unknown): value is GoalAssigner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.threadId !== 'string' || !Number.isFinite(record.goalCreatedAt)) return false;
  if (record.goalId !== undefined && (typeof record.goalId !== 'string' || !GOAL_ID.test(record.goalId))) return false;
  const keys = Object.keys(record).filter(key => key !== 'goalId').sort().join();
  if (keys === 'goalCreatedAt,threadId,unrouted') {
    return GOAL_UNROUTED_REASONS.includes(record.unrouted as GoalUnroutedReason);
  }
  return keys === 'goalCreatedAt,sender,source,threadId' && !!parseSubmissionSender(record.sender)?.thread &&
    GOAL_ASSIGNER_SOURCES.includes(record.source as string);
}

/** Prefix of the client message ID under which a return command delivers an
 * outcome or a Goal notice to the sender's thread (`outcome-<id>`). */
export const OUTCOME_DELIVERY_ID_PREFIX = 'outcome-';

/**
 * True when a submission is itself the delivery of an outcome or Goal notice.
 * Such a turn is never watched and never makes its sender the thread's
 * sender: returning the outcome of an outcome would make two idle threads
 * answer each other without end.
 */
export function isOutcomeDelivery(clientUserMessageId: string): boolean {
  return clientUserMessageId.startsWith(OUTCOME_DELIVERY_ID_PREFIX);
}

/** A JSON array of non-empty argv strings (no shell), or null when unusable. */
export function parseOutcomeReturnCommand(raw: string | undefined): string[] | null {
  if (!raw?.trim()) return null;
  try {
    const argv = JSON.parse(raw) as unknown;
    return Array.isArray(argv) && argv.length > 0 &&
      argv.every(part => typeof part === 'string' && part.length > 0) ? argv as string[] : null;
  } catch { return null; }
}

/** Delay before the next attempt after `attempts` failed deliveries. */
export function outcomeRetryDelayMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000);
}

export function truncateOutcomeSummary(text: string): string {
  if (text.length <= OUTCOME_SUMMARY_LIMIT) return text;
  const cut = text.slice(0, OUTCOME_SUMMARY_LIMIT);
  // Never end on half of a surrogate pair.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** One user input of a turn and the last non-empty assistant text that
 * followed it before the next user input ('' when none did). */
export type TurnInputReply = { clientId: string | null; reply: string };

/** The user inputs of a turn in order, each with its own reply, from the
 * turn's ordered items. Null when the items are not a list. */
export function turnInputReplies(items: unknown): TurnInputReply[] | null {
  if (!Array.isArray(items)) return null;
  const inputs: TurnInputReply[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const { type, clientId, text } = item as { type?: unknown; clientId?: unknown; text?: unknown };
    if (type === 'userMessage') {
      inputs.push({ clientId: typeof clientId === 'string' ? clientId : null, reply: '' });
    } else if (type === 'agentMessage' && typeof text === 'string' && text && inputs.length) {
      inputs[inputs.length - 1]!.reply = truncateOutcomeSummary(text);
    }
  }
  return inputs;
}

/** The outcome of one input of an ended turn, or null while the turn's items
 * are needed and have not been read. An input is found by the client ID of
 * its user message item, never by its text. An entry recorded without that ID
 * cannot be matched to an item at all: a turn holding a single input may hold
 * another one than this entry's, so it reports that its reply is unknown and
 * never receives any text of the turn. */
export function inputOutcome(inputClientId: string | undefined,
  turn: { summary: string; inputs: TurnInputReply[] | null }):
  { summary: string; admission: InputAdmission; reply: OutcomeReply } | null {
  const none = (admission: InputAdmission) =>
    ({ summary: NO_SEPARATE_REPLY_SUMMARY, admission, reply: 'no_separate_reply' as const });
  if (inputClientId === undefined) {
    return { summary: UNKNOWN_REPLY_SUMMARY, admission: 'unknown', reply: 'unknown' };
  }
  // Never decided without the turn's saved items.
  if (!turn.inputs) return null;
  const index = turn.inputs.findIndex(input => input.clientId === inputClientId);
  // Not found, or found twice: never another input's reply.
  if (index < 0 || turn.inputs.some((input, at) => at !== index && input.clientId === inputClientId)) {
    return { summary: UNKNOWN_REPLY_SUMMARY, admission: 'unknown', reply: 'unknown' };
  }
  const admission = index === 0 ? 'started' : 'steered';
  const text = turn.inputs[index]!.reply;
  return text ? { summary: text, admission, reply: 'own_reply' } : none(admission);
}

export type OutcomeReturnsOptions = {
  /** Directory holding `outcome-returns-2.json`; defaults to the app data dir. */
  root?: string;
  /** Raw `WORKSTATION_OUTCOME_RETURN_COMMAND` value. */
  command: string | undefined;
  now?: () => number;
  /** One bounded read of whether a watched turn already ended: at startup for
   * every watched turn, when a watch is recorded for a turn not seen ending,
   * and then periodically for every turn still watched. */
  readTurn?: (threadId: string, turnId: string) =>
    Promise<{ outcome: TurnOutcome; terminalOutcome?: TerminalOutcome; summary: string; items?: unknown[] } | null>;
  commandTimeoutMs?: number;
  /** Interval of the periodic re-check of watched turns; 0 disables it. */
  recheckMs?: number;
  /** How long a caller waits for one end check (default 10 seconds). */
  readTimeoutMs?: number;
};

/** An entry owes a notice only as a closed_unanswered return of a known turn. */
function validNotice(entry: OutcomeReturn | CreatedTurnReturn): boolean {
  const notice = entry.notice;
  if (notice === undefined) return true;
  return entry.result === 'closed_unanswered' && typeof entry.turnId === 'string' &&
    (entry.outcome === 'completed' || entry.outcome === 'interrupted') &&
    !!notice && typeof notice === 'object' && STATUSES.includes(notice.status) &&
    notice.status !== ('watching' as OutcomeReturnStatus) &&
    Number.isInteger(notice.attempts) && notice.attempts >= 0 &&
    (notice.nextAttemptAt === undefined || typeof notice.nextAttemptAt === 'string') &&
    typeof notice.updatedAt === 'string' &&
    Object.keys(notice).every(key => ['status', 'attempts', 'nextAttemptAt', 'updatedAt'].includes(key));
}

function validCoalesced(value: unknown): value is CoalescedReturn {
  const c = value as CoalescedReturn;
  return !!c && typeof c === 'object' && Number.isSafeInteger(c.count) && c.count > 1 &&
    SUBMISSION_ID.test(c.firstClientUserMessageId) && SUBMISSION_ID.test(c.latestClientUserMessageId) &&
    Array.isArray(c.actionable) && c.actionable.length <= COALESCED_ACTIONABLE_LIMIT &&
    c.actionable.every(item => !!item && /^[0-9a-f]{64}$/.test(item.id) &&
      SUBMISSION_ID.test(item.clientUserMessageId) && [...OUTCOMES, 'usageLimited'].includes(item.outcome) &&
      RESULTS.includes(item.result) && item.result !== 'delivered') &&
    Number.isSafeInteger(c.more) && c.more >= 0 && c.actionable.length + c.more < c.count;
}

/** The fixed sentence that opens a coalesced return's summary: IDs, counts
 * and result words only. It names every listed input needing follow-through,
 * since the receiver shows the sender only the text. `more` is 0 for every
 * group formed now (an input that does not fit is not grouped); it is kept
 * for carriers stored by earlier builds. */
export function coalescedSummary(c: CoalescedReturn): string {
  const named = c.actionable.map(item => `${item.clientUserMessageId} (${item.result})`).join(', ');
  return `This return covers ${c.count} inputs from you in this turn, first ${c.firstClientUserMessageId}, ` +
    `latest ${c.latestClientUserMessageId}; ` + (named
    ? `earlier inputs needing follow-through: ${named}${c.more ? ` and ${c.more} more` : ''}.`
    : c.more ? `${c.more} earlier inputs need follow-through.` : 'no earlier input needs follow-through.');
}

/** The receiving Blue command rejects a return document longer than this
 * (string length of the whole JSON document read from standard input):
 * Blue src/peer-client.ts:391 and src/agent-control.ts:1577 at fe494f92. */
export const OUTCOME_RECEIVER_DOCUMENT_LIMIT = 16_384;
/** Blue delivers a turn return as `${head}\n\n${summary.trim()}` cut to this
 * many characters (src/peer-client.ts:441 at fe494f92). */
export const OUTCOME_RECEIVER_MESSAGE_LIMIT = 4000;
/** Longest head Blue puts before the summary (src/peer-client.ts:439-440,
 * thread and request IDs at most 160 characters), plus the blank line. */
export const OUTCOME_RECEIVER_HEAD_MAX = '[Outcome return: usageLimited] thread '.length + 160 +
  ' finished the turn started by your message '.length + 160 + '.'.length + 2;
/** Most characters of a serialized turn return. The 4384 below the receiver
 * cap cover a receiver that measures bytes of multi-byte text split across
 * stdin chunks, and a later field, without a change on both sides at once. */
export const OUTCOME_DOCUMENT_BUDGET = 12_000;
/** Most characters of a turn return's summary, so that the receiver's head
 * and the summary stay within its message cut (4000 - 404 = 3596). */
export const OUTCOME_TURN_TEXT_BUDGET = 3500;
/** Most characters of a coalesced return's opening sentence; the other 1000
 * of the text budget are kept for the free-form summary after it. */
export const OUTCOME_COALESCED_SENTENCE_BUDGET = 2500;

type TurnPayload = Extract<OutcomeReturnPayload, { kind: 'turn' }>;
const cutText = (text: string, length: number) => {
  if (text.length <= length) return text;
  const cut = text.slice(0, Math.max(0, length));
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/** A turn return within both receiver limits. A coalesced return's sentence
 * comes first and is never cut; the free-form summary is cut to the text
 * budget, and shortened further while the document is over budget. Only a
 * carrier stored by an earlier build can still be over: its listed items then
 * move to `more`. Null when even that is over budget. */
export function fitTurnPayload(base: Omit<TurnPayload, 'summary' | 'coalesced'>, free: string,
  coalesced?: CoalescedReturn): TurnPayload | null {
  const c = coalesced && structuredClone(coalesced);
  let sentence = c ? coalescedSummary(c) : '';
  let text = cutText(free, OUTCOME_TURN_TEXT_BUDGET - (sentence ? sentence.length + 2 : 0));
  const build = (): TurnPayload => ({ ...base, summary: [sentence, text].filter(Boolean).join('\n\n'),
    ...(c && { coalesced: c }) });
  let payload = build();
  while (JSON.stringify(payload).length > OUTCOME_DOCUMENT_BUDGET && text) {
    text = cutText(text, Math.floor(text.length / 2));
    payload = build();
  }
  while ((JSON.stringify(payload).length > OUTCOME_DOCUMENT_BUDGET ||
      payload.summary.length > OUTCOME_TURN_TEXT_BUDGET) && c?.actionable.length) {
    c.actionable.pop();
    c.more += 1;
    sentence = coalescedSummary(c);
    payload = build();
  }
  return JSON.stringify(payload).length > OUTCOME_DOCUMENT_BUDGET ||
    payload.summary.length > OUTCOME_TURN_TEXT_BUDGET ? null : payload;
}

/** The fields of a turn return other than its summary and grouping. */
function turnPayloadBase(entry: OutcomeReturn): Omit<TurnPayload, 'summary' | 'coalesced'> {
  return { version: 1, kind: 'turn', id: entry.id, to: { ...entry.sender },
    from: { threadId: entry.threadId, turnId: entry.turnId },
    clientUserMessageId: entry.clientUserMessageId, outcome: entry.outcome ?? 'failed',
    // An entry resolved by an earlier release carries the turn's final text.
    admission: entry.admission ?? 'unknown', reply: entry.reply ?? 'turn_reply' };
}

/** A return whose first send has started keeps its ID and is never regrouped:
 * the receiver may already hold it. Entries of earlier releases mark that by
 * a failed attempt only. */
const sendStarted = (entry: OutcomeReturn) => entry.sendStartedAt !== undefined || entry.attempts > 0;

/** True while an entry still owes delivery of its return or its notice. */
const owesDelivery = (entry: StoredEntry) => entry.status === 'pending' || entry.status === 'watching' ||
  (entry.kind !== 'goal' && entry.notice?.status === 'pending');

function validEntry(value: unknown): value is StoredEntry {
  if (value && typeof value === 'object' && (value as CreatedTurnReturn).kind === 'created_turn') {
    const entry = value as CreatedTurnReturn;
    return entry.origin === 'create' && typeof entry.threadId === 'string' && !!entry.threadId &&
      (entry.turnId === null || typeof entry.turnId === 'string') &&
      (entry.turnId !== null || entry.outcome === 'unknown' && entry.status !== 'watching') &&
      !!parseSubmissionSender(entry.sender)?.thread &&
      SUBMISSION_ID.test(entry.clientUserMessageId) &&
      entry.id === createdTurnReturnId(entry.threadId, entry.turnId, entry.clientUserMessageId) &&
      STATUSES.includes(entry.status) &&
      (entry.status === 'watching'
        ? entry.outcome === undefined && entry.lastAgentMessageItemId === undefined
        : entry.outcome !== undefined && entry.lastAgentMessageItemId !== undefined) &&
      (entry.outcome === undefined || [...OUTCOMES, 'usageLimited', 'unknown'].includes(entry.outcome)) &&
      (entry.result === undefined || (entry.status !== 'watching' && RESULTS.includes(entry.result))) &&
      (entry.lastAgentMessageItemId === undefined || entry.lastAgentMessageItemId === null ||
        SUBMISSION_ID.test(entry.lastAgentMessageItemId)) &&
      Number.isInteger(entry.attempts) && entry.attempts >= 0 &&
      (entry.nextAttemptAt === undefined || typeof entry.nextAttemptAt === 'string') &&
      typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string' &&
      Object.keys(entry).every(key => ['kind', 'origin', 'id', 'threadId', 'turnId', 'sender',
        'clientUserMessageId', 'status', 'outcome', 'lastAgentMessageItemId', 'result', 'notice', 'attempts',
        'nextAttemptAt', 'createdAt', 'updatedAt'].includes(key)) && validNotice(entry);
  }
  if (value && typeof value === 'object' && (value as GoalNoticeReturn).kind === 'goal') {
    const entry = value as GoalNoticeReturn;
    const route = entry.status === 'unrouted'
      ? entry.sender === undefined && GOAL_UNROUTED_REASONS.includes(entry.unrouted) && entry.attempts === 0 &&
        entry.nextAttemptAt === undefined
      : entry.unrouted === undefined && !!parseSubmissionSender(entry.sender) && STATUSES.includes(entry.status) &&
        entry.status !== ('watching' as OutcomeReturnStatus);
    // Keep earlier exact capacity receipts readable under their already-issued IDs.
    const hasPriorCapacityId = () => {
      if (!exactCapacityUnconfirmed(entry.goal)) return false;
      const timed = timedGoalNoticeId(entry.threadId, entry.goal);
      return entry.id === timed || (entry.sender !== undefined && entry.id === recipientGoalNoticeId(timed, entry.sender));
    };
    return typeof entry.threadId === 'string' && validGoalNotice(entry.goal) &&
      (entry.id === goalNoticeId(entry.threadId, entry.goal) ||
        hasPriorCapacityId() ||
        entry.goal.goalId !== undefined &&
        entry.id === legacyGoalNoticeId(entry.threadId, entry.goal) ||
        entry.sender !== undefined && entry.id === recipientGoalNoticeId(
          goalNoticeId(entry.threadId, entry.goal), entry.sender) ||
        entry.goal.reason === 'resume_bound_reached' && entry.status === 'unrouted' &&
          entry.id === unroutedBoundNoticeId(goalNoticeId(entry.threadId, entry.goal), entry.unrouted)) && route &&
      Number.isInteger(entry.attempts) && entry.attempts >= 0 &&
      (entry.nextAttemptAt === undefined || typeof entry.nextAttemptAt === 'string') &&
      typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string';
  }
  const entry = value as OutcomeReturn & { kind?: unknown };
  return !!entry && typeof entry === 'object' && entry.kind === undefined && /^[0-9a-f]{64}$/.test(entry.id) &&
    typeof entry.threadId === 'string' && typeof entry.turnId === 'string' &&
    !!parseSubmissionSender(entry.sender) && typeof entry.clientUserMessageId === 'string' &&
    SUBMISSION_ID.test(entry.clientUserMessageId) &&
    (entry.inputClientId === undefined ||
      (typeof entry.inputClientId === 'string' && SUBMISSION_ID.test(entry.inputClientId))) &&
    (entry.admission === undefined || ADMISSIONS.includes(entry.admission)) &&
    (entry.reply === undefined || REPLIES.includes(entry.reply)) &&
    (entry.result === undefined || (entry.status !== 'watching' && RESULTS.includes(entry.result))) &&
    validNotice(entry) &&
    (entry.coalescedInto === undefined || (typeof entry.coalescedInto === 'string' &&
      /^[0-9a-f]{64}$/.test(entry.coalescedInto) && entry.coalesced === undefined)) &&
    (entry.status === 'coalesced') === (entry.coalescedInto !== undefined) &&
    (entry.coalesced === undefined || validCoalesced(entry.coalesced)) &&
    (entry.id === outcomeReturnId(entry.threadId, entry.turnId, entry.clientUserMessageId) ||
      entry.id === earlierOutcomeReturnId(entry.threadId, entry.turnId)) &&
    (STATUSES.includes(entry.status as OutcomeReturnStatus) || entry.status === 'coalesced') &&
    (entry.outcome === undefined || [...OUTCOMES, 'usageLimited'].includes(entry.outcome)) &&
    (entry.summary === undefined || typeof entry.summary === 'string') &&
    (entry.sendStartedAt === undefined || (typeof entry.sendStartedAt === 'string' && entry.status !== 'coalesced')) &&
    Number.isInteger(entry.attempts) && entry.attempts >= 0 &&
    (entry.nextAttemptAt === undefined || typeof entry.nextAttemptAt === 'string') &&
    typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string';
}

/**
 * Durable record of sender-attributed turns whose outcome is returned to the
 * sending host by a configured command, and of Goal notices sent to the agent
 * bound as each Goal's assigner through the same command, with those
 * bindings. One private file, atomically replaced
 * (temp file, fsync, rename, directory fsync) under a serialised write chain.
 * Delivery is at-least-once: a restart during a running command retries it,
 * so receivers must deduplicate on `id`.
 */
export class OutcomeReturns {
  private entries: StoredEntry[] = [];
  /** Visible Goal admission with unconfirmed directory durability. A cold
   * reopen can also see a replacement that did not finish syncing. */
  private unconfirmedGoalState?: { entries: StoredEntry[]; startupAssigners?: GoalAssigner[]; refused: GoalRefusal[] };
  private refused: GoalRefusal[] = [];
  private roomListener?: () => void;
  private lastRoom = 0;
  private assigners: GoalAssigner[] = [];
  private chain = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private recheckTimer?: ReturnType<typeof setInterval>;
  /** The one outstanding end check per watched turn. */
  private readonly checks = new Map<string, Promise<void>>();
  private delivering?: Promise<void>;
  private child?: ChildProcess;
  private stopping = false;
  private refusalLogged = false;
  /** Turns that ended before their watch was recorded (in-memory, bounded). */
  private readonly recentlyEnded = new Map<string,
    { outcome: TurnOutcome; terminalOutcome: TerminalOutcome; summary: string;
      inputs: TurnInputReply[] | null; lastAgentMessageItemId: string | null }>();
  /** Saved reads refused as earlier than a turn's live final text, per turn (in-memory). */
  private readonly earlyReads = new Map<string, number>();
  private readonly file: string;
  /** The state file of releases before Goal assigners were bound. */
  private readonly earlierFile: string;
  private readonly argv: string[] | null;
  private readonly now: () => number;
  private readonly commandTimeoutMs: number;

  constructor(private readonly options: OutcomeReturnsOptions) {
    const root = options.root ?? getInterpreterAppDataDir();
    this.file = path.join(root, 'outcome-returns-2.json');
    this.earlierFile = path.join(root, 'outcome-returns.json');
    this.argv = parseOutcomeReturnCommand(options.command);
    this.now = options.now ?? Date.now;
    this.commandTimeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  }

  /** Load durable state, reconcile watched turns once, and start delivery. */
  async initialize(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const read = async (file: string) => {
      try { return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return null;
      }
    };
    const state = await read(this.file);
    if (state) {
      const refused = state.refusedGoals === undefined ? [] : state.refusedGoals;
      if (state.version !== 2 || !Array.isArray(state.entries) || !state.entries.every(validEntry) ||
          !Array.isArray(refused) || refused.length > GOAL_ASSIGNER_LIMIT || !refused.every(validGoalRefusal) ||
          new Set(refused.map(r => r.threadId)).size !== refused.length ||
          new Set(refused.map(r => r.token)).size !== refused.length ||
          !Array.isArray(state.goalAssigners) || state.goalAssigners.length > GOAL_ASSIGNER_LIMIT ||
          !state.goalAssigners.every(validGoalAssigner)) {
        throw new Error('Invalid outcome return state');
      }
      if (refused.length || state.entries.some(entry => entry.kind === 'goal' && entry.status === 'pending')) {
        // Seeing the file after a process restart does not establish that the
        // last rename was durable. Fence startup repair, reconciliation and
        // delivery just as for a replacement made in this process.
        this.unconfirmedGoalState = { entries: state.entries, startupAssigners: state.goalAssigners, refused };
      } else {
        this.entries = state.entries;
        this.assigners = state.goalAssigners;
        if (this.repairGoalAssigners()) await this.save();
      }
    } else {
      // First start on this format: carry over the earlier file's entries. That
      // file is left as it is, so the release that wrote it can still read it.
      const earlier = await read(this.earlierFile);
      if (earlier) {
        if (earlier.version !== 1 || !Array.isArray(earlier.entries) || !earlier.entries.every(validEntry)) {
          throw new Error('Invalid outcome return state');
        }
        this.entries = earlier.entries;
      }
      // Written now rather than on the first change, so the file shows what
      // this start loaded.
      await this.save();
    }
    if (!this.argv) {
      if (this.options.command?.trim()) {
        console.error('[Outcome returns] WORKSTATION_OUTCOME_RETURN_COMMAND is not a JSON array of strings; outcomes stay pending.');
      } else {
        console.info('[Outcome returns] No return command configured; outcomes stay pending.');
      }
    }
    await this.reconcileWatching();
    this.timer = setInterval(() => { void this.deliverDue().catch(console.error); }, TICK_MS);
    this.timer.unref?.();
    // A turn whose end was missed (a failed or timed-out read, a lost
    // notification) is read again on a bounded interval while it is watched.
    const recheckMs = this.options.recheckMs ?? RECHECK_MS;
    if (recheckMs > 0) {
      this.recheckTimer = setInterval(() => { void this.reconcileWatching().catch(console.error); }, recheckMs);
      this.recheckTimer.unref?.();
    }
  }

  /** Stop the timers and any running command; a stopped attempt stays pending. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    this.timer = undefined;
    this.recheckTimer = undefined;
    this.child?.kill('SIGKILL');
    await this.delivering;
    // A hung read is not waited for beyond its bound; its late result is ignored.
    await Promise.allSettled([...this.checks.values()].map(check => this.bounded(check)));
    await this.chain;
  }

  /** Record that one sender's input started or steered a turn. Each input of a
   * turn is watched separately and gets its own return. Idempotent per input;
   * false when the store is full. A turn not seen ending is read once, so a
   * watch recorded after its turn ended still resolves. `inputClientId` is
   * the client ID of the input's user message item in the turn, which finds
   * the part of the turn that answered this input. */
  async watch(threadId: string, turnId: string, sender: SubmissionSender,
    clientUserMessageId: string, inputClientId?: string): Promise<boolean> {
    const checked = parseSubmissionSender(sender);
    if (!checked || !SUBMISSION_ID.test(clientUserMessageId) ||
        (inputClientId !== undefined && !SUBMISSION_ID.test(inputClientId))) throw new Error('Invalid outcome return');
    if (isOutcomeDelivery(clientUserMessageId)) return true;
    const id = outcomeReturnId(threadId, turnId, clientUserMessageId);
    const result = await this.exclusive(async () => {
      // A carried-over entry has the earlier ID; the input itself identifies it.
      if (this.entries.some(entry => entry.id === id || (entry.kind === undefined && entry.threadId === threadId &&
          entry.turnId === turnId && entry.clientUserMessageId === clientUserMessageId))) return 'known' as const;
      if (!this.makeRoom()) return 'full' as const;
      const at = new Date(this.now()).toISOString();
      const entry: OutcomeReturn = { id, threadId, turnId, sender: checked, clientUserMessageId,
        ...(inputClientId !== undefined && { inputClientId }),
        status: 'watching', attempts: 0, createdAt: at, updatedAt: at };
      // Kept, not taken: another input of the same turn may be watched next.
      const ended = this.recentlyEnded.get(turnKey(threadId, turnId));
      const resolved = ended && inputOutcome(inputClientId, ended);
      // Grouping may change earlier entries of the turn; a failed write undoes
      // those changes too, so none points at a carrier that is not kept.
      const restore = ended && resolved ? this.snapshotTurn(threadId, turnId) : undefined;
      this.entries.push(entry);
      if (ended && resolved) {
        this.resolveInput(entry, ended, resolved, at);
        this.coalesceSenderInputs(threadId, turnId, at);
      }
      // A watch that is not on disk is not kept: a retry records it again
      // rather than finding it known and reporting it recorded.
      try { await this.save(); }
      catch (error) { this.entries.splice(this.entries.indexOf(entry), 1); restore?.(); throw error; }
      return resolved ? 'known' as const : 'watching' as const;
    });
    if (result === 'full') return false;
    if (result === 'watching') await this.checkEnded(threadId, turnId);
    return true;
  }

  /** Persist the exact first turn before acknowledging a sender-attributed create. */
  async watchCreated(threadId: string, turnId: string, sender: SubmissionSender,
    clientUserMessageId: string): Promise<boolean> {
    const checked = parseSubmissionSender(sender);
    if (!checked?.thread || !SUBMISSION_ID.test(clientUserMessageId)) throw new Error('Invalid created-turn return');
    if (isOutcomeDelivery(clientUserMessageId)) return true;
    const id = createdTurnReturnId(threadId, turnId, clientUserMessageId);
    const state = await this.exclusive(async () => {
      if (this.entries.some(entry => entry.id === id)) return 'known' as const;
      if (!this.makeRoom()) return 'full' as const;
      const at = new Date(this.now()).toISOString();
      const entry: CreatedTurnReturn = { kind: 'created_turn', origin: 'create', id, threadId, turnId,
        sender: checked, clientUserMessageId, status: 'watching', attempts: 0, createdAt: at, updatedAt: at };
      const ended = this.recentlyEnded.get(turnKey(threadId, turnId));
      this.entries.push(entry);
      if (ended?.inputs) this.resolveCreated(entry, ended, at);
      try { await this.save(); } catch (error) { this.entries.splice(this.entries.indexOf(entry), 1); throw error; }
      return entry.status === 'pending' ? 'known' as const : 'watching' as const;
    });
    if (state === 'full') return false;
    if (state === 'watching') await this.checkEnded(threadId, turnId);
    return true;
  }

  /** A created native thread without a first turn ID still owes exactly one
   * sender notice. Pre-native failures cannot name a thread and owe none. */
  async createdWithoutTurn(threadId: string, sender: SubmissionSender,
    clientUserMessageId: string): Promise<boolean> {
    const checked = parseSubmissionSender(sender);
    if (!checked?.thread || !SUBMISSION_ID.test(clientUserMessageId) || !threadId ||
        !SUBMISSION_ID.test(threadId)) throw new Error('Invalid created-turn return');
    if (isOutcomeDelivery(clientUserMessageId)) return true;
    return this.exclusive(async () => {
      const id = createdTurnReturnId(threadId, null, clientUserMessageId);
      if (this.entries.some(entry => entry.id === id)) return true;
      if (!this.makeRoom()) return false;
      const at = new Date(this.now()).toISOString();
      const entry: CreatedTurnReturn = { kind: 'created_turn', origin: 'create', id,
        threadId, turnId: null, sender: checked, clientUserMessageId,
        status: 'pending', outcome: 'unknown', lastAgentMessageItemId: null, result: 'unknown',
        attempts: 0, nextAttemptAt: at, createdAt: at, updatedAt: at };
      this.entries.push(entry);
      try { await this.save(); } catch (error) { this.entries.splice(this.entries.indexOf(entry), 1); throw error; }
      return true;
    });
  }

  /** Mark every watch of a turn as ended, each with the outcome of its own
   * input (see `inputOutcome`); an unknown turn is only remembered briefly in
   * memory in case a watch is recorded just after it ends. `items` are the
   * turn's ordered items from a full history read; without them (`undefined`,
   * a live notification) a watch that needs them stays watching and the turn
   * is read. */
  async turnEnded(threadId: string, turnId: string, outcome: TurnOutcome, summary: string,
    items?: unknown, terminalOutcome: TerminalOutcome = outcome): Promise<void> {
    const awaitingItems = await this.exclusive(async () => {
      const key = turnKey(threadId, turnId);
      const previous = this.recentlyEnded.get(key);
      // A saved turn read before its final assistant item was written would
      // report an input as unanswered. The live notification carried the
      // turn's final text: while the saved items do not end with it yet, keep
      // watching and let the re-check read again, a bounded number of times.
      if (items !== undefined && previous && previous.inputs === null && previous.summary &&
          previous.summary !== truncateOutcomeSummary(summary)) {
        const early = (this.earlyReads.get(key) ?? 0) + 1;
        if (early <= EARLY_READ_LIMIT) {
          this.earlyReads.set(key, early);
          return false;
        }
      }
      this.earlyReads.delete(key);
      this.recentlyEnded.delete(key);
      const ended = { outcome, terminalOutcome, summary: truncateOutcomeSummary(summary),
        inputs: turnInputReplies(items) ?? previous?.inputs ?? null,
        lastAgentMessageItemId: items === undefined ? previous?.lastAgentMessageItemId ?? null
          : lastAgentMessageItemId(items) };
      this.recentlyEnded.set(key, ended);
      if (this.recentlyEnded.size > RECENTLY_ENDED_LIMIT) {
        this.recentlyEnded.delete(this.recentlyEnded.keys().next().value!);
      }
      const ofTurn = this.entries.filter((item): item is OutcomeReturn | CreatedTurnReturn =>
        (item.kind === undefined || item.kind === 'created_turn') &&
        item.threadId === threadId && item.turnId === turnId);
      const watching = ofTurn.filter(item => item.status === 'watching');
      if (!watching.length) return false;
      const at = new Date(this.now()).toISOString();
      let waiting = false;
      let changed = false;
      for (const entry of watching) {
        if (entry.kind === 'created_turn') {
          if (ended.inputs === null) { waiting = true; continue; }
          this.resolveCreated(entry, ended, at);
          changed = true;
          continue;
        }
        const resolved = inputOutcome(entry.inputClientId, ended);
        if (!resolved) { waiting = true; continue; }
        this.resolveInput(entry, ended, resolved, at);
        changed = true;
      }
      if (changed) this.coalesceSenderInputs(threadId, turnId, at);
      if (changed) await this.save();
      return waiting;
    });
    // The read reports the turn again with its items; a failed or empty read
    // is retried on the re-check interval.
    if (awaitingItems && items === undefined) await this.checkEnded(threadId, turnId);
  }

  /** Set a watched input's outcome and result; queue its unanswered notice. */
  private resolveInput(entry: OutcomeReturn, ended: { terminalOutcome: TerminalOutcome },
    resolved: { summary: string; admission: InputAdmission; reply: OutcomeReply }, at: string) {
    const result = outcomeResult(ended.terminalOutcome, replyAnswered(resolved.reply));
    Object.assign(entry, { status: 'pending', outcome: ended.terminalOutcome, ...resolved, result,
      nextAttemptAt: at, updatedAt: at });
    this.noticeUnanswered(entry, at);
  }

  /** A sender whose several inputs reached one turn without a reply of
   * their own is sent one return for those, not one return (and one wake)
   * per input. An input with its own reply (`own_reply`, or the turn text of
   * an entry resolved by an earlier release) is never grouped: its return is
   * sent as before, with its reply. Of each sender's (computer and thread)
   * other inputs of the turn (`no_separate_reply` or `unknown`) that are not
   * sent yet, the last one's return is sent; it carries the count, the first
   * and latest request IDs of that group, and every earlier one whose own
   * result needs follow-through (bounded, with a count of the rest). Each
   * earlier entry keeps its own outcome, admission, reply, result and summary,
   * and is marked `coalesced` into that return in the same write, so a
   * restart never sends it; its effective status follows that return's; a pending unanswered notice of it is dropped,
   * since the grouped return names it. Inputs of different senders are never
   * grouped; a return already sent is never regrouped. */
  private coalesceSenderInputs(threadId: string, turnId: string, at: string): void {
    const ofTurn = this.entries.filter((entry): entry is OutcomeReturn => entry.kind === undefined &&
      entry.threadId === threadId && entry.turnId === turnId);
    // A return whose send has started counts as sent: a later input gets its own.
    const unsent = new Set(ofTurn.filter(entry => entry.status === 'pending' && !sendStarted(entry))
      .map(entry => entry.id));
    const bySender = new Map<string, OutcomeReturn[]>();
    for (const entry of ofTurn) {
      // Not sent yet: pending, or delivered only through a return still pending.
      if (!unsent.has(entry.id) && !(entry.status === 'coalesced' && unsent.has(entry.coalescedInto!))) continue;
      // A reply of its own is always sent on its own return.
      if (entry.reply !== 'no_separate_reply' && entry.reply !== 'unknown') continue;
      const key = JSON.stringify([entry.sender.computer, entry.sender.thread ?? null]);
      bySender.set(key, [...bySender.get(key) ?? [], entry]);
    }
    for (const inputs of bySender.values()) {
      const carrier = inputs[inputs.length - 1]!;
      const candidates = inputs.slice(0, -1);
      // The receiver shows the sender only the text, so every grouped input
      // needing follow-through is named in the sentence. Inputs are added in
      // order while the sentence stays within its budget; the first one always
      // fits. The rest are not grouped and keep their own return and notice.
      // The sentence is sized with the largest count and the first candidate,
      // which bound the final ones.
      const earlier: OutcomeReturn[] = [];
      const actionable: CoalescedInput[] = [];
      let full = false;
      for (const entry of candidates) {
        if (entry.result === 'delivered') { earlier.push(entry); continue; }
        if (full) continue;
        const item: CoalescedInput = { id: entry.id, clientUserMessageId: entry.clientUserMessageId,
          outcome: entry.outcome ?? 'failed', result: entry.result ?? 'unknown' };
        const trial = coalescedSummary({ count: inputs.length, firstClientUserMessageId: inputs[0]!.clientUserMessageId,
          latestClientUserMessageId: carrier.clientUserMessageId, actionable: [...actionable, item], more: 0 });
        if (trial.length > OUTCOME_COALESCED_SENTENCE_BUDGET || actionable.length >= COALESCED_ACTIONABLE_LIMIT) {
          full = true;
          continue;
        }
        earlier.push(entry);
        actionable.push(item);
      }
      const grouped = new Set(earlier.map(entry => entry.id));
      const coalesced: CoalescedReturn | undefined = earlier.length ? { count: earlier.length + 1,
        firstClientUserMessageId: earlier[0]!.clientUserMessageId,
        latestClientUserMessageId: carrier.clientUserMessageId, actionable, more: 0 } : undefined;
      // A group whose return would not fit the document budget even without
      // free-form text (impossible with IDs of at most 160 characters) is not
      // formed, so its inputs are sent ungrouped.
      const fitted = coalesced && fitTurnPayload(turnPayloadBase(carrier), '', coalesced);
      const keep = fitted?.coalesced?.actionable.length === actionable.length ? fitted.coalesced : undefined;
      for (const entry of candidates) {
        if (keep && grouped.has(entry.id)) {
          if (entry.coalescedInto === carrier.id) continue;
          entry.status = 'coalesced';
          entry.coalescedInto = carrier.id;
          delete entry.coalesced;
          delete entry.nextAttemptAt;
          if (entry.notice?.status === 'pending') delete entry.notice;
          entry.updatedAt = at;
          continue;
        }
        // Not grouped (any more): its own return and notice, as without grouping.
        if (entry.status === 'coalesced') {
          entry.status = 'pending';
          delete entry.coalescedInto;
          entry.nextAttemptAt = at;
          entry.updatedAt = at;
          this.noticeUnanswered(entry, at);
        }
        if (entry.coalesced) { delete entry.coalesced; entry.updatedAt = at; }
      }
      if (keep) carrier.coalesced = keep;
      else delete carrier.coalesced;
      carrier.updatedAt = at;
    }
  }

  /** Copies of the turn's input entries, put back by the returned function. */
  private snapshotTurn(threadId: string, turnId: string): () => void {
    const saved = this.entries.filter(entry => entry.kind === undefined && entry.threadId === threadId &&
      entry.turnId === turnId).map(entry => [entry, structuredClone(entry)] as const);
    return () => {
      for (const [entry, copy] of saved) {
        for (const key of Object.keys(entry)) delete (entry as Record<string, unknown>)[key];
        Object.assign(entry, copy);
      }
    };
  }

  /** Set a created first turn's outcome and result; queue its unanswered
   * notice. The creating input is answered only by an assistant message in its
   * own part (before the next input); a reply to a later steered input never
   * counts for it. */
  private resolveCreated(entry: CreatedTurnReturn,
    ended: { terminalOutcome: TerminalOutcome; inputs: TurnInputReply[] | null; lastAgentMessageItemId: string | null },
    at: string) {
    const inputs = ended.inputs ?? [];
    const matches = inputs[0]?.clientId === entry.clientUserMessageId &&
      inputs.filter(input => input.clientId === entry.clientUserMessageId).length === 1;
    const outcome: CreatedTurnOutcome = matches ? ended.terminalOutcome : 'unknown';
    Object.assign(entry, { status: 'pending', outcome,
      lastAgentMessageItemId: matches ? ended.lastAgentMessageItemId : null,
      result: outcomeResult(outcome, matches ? inputs[0]!.reply !== '' : null),
      nextAttemptAt: at, updatedAt: at });
    this.noticeUnanswered(entry, at);
  }

  /** The one notice of a `closed_unanswered` return, set on the return in the
   * same write that resolves it: it needs no free slot, so a full store can
   * neither refuse nor lose it, and a restart neither loses nor repeats it. */
  private noticeUnanswered(entry: OutcomeReturn | CreatedTurnReturn, at: string): void {
    if (entry.result !== 'closed_unanswered' || entry.turnId === null || entry.notice ||
        (entry.kind === undefined && entry.coalescedInto) ||
        (entry.outcome !== 'completed' && entry.outcome !== 'interrupted')) return;
    entry.notice = { status: 'pending', attempts: 0, nextAttemptAt: at, updatedAt: at };
  }

  /**
   * The Goal's assigner, bound the first time it is asked for and never
   * changed afterwards. From the recorded attributed inputs of the thread
   * (deliveries of outcomes and Goal notices are never recorded):
   * the one sender with a thread among the inputs of `turnId` (the turn in
   * which the Goal was observed), else the one sender with a thread among all
   * of the thread's inputs. A thread with no recorded input gets no record (a
   * local Goal); otherwise the Goal is recorded unrouted rather than guessed.
   */
  async bindGoalAssigner(threadId: string, goalCreatedAt: number, turnId: string | null,
    goalId?: string): Promise<GoalAssigner | null> {
    return this.exclusive(async () => {
      if (goalId !== undefined && !GOAL_ID.test(goalId)) return null;
      const known = this.findGoalAssigner(threadId, goalCreatedAt, goalId);
      if (known) return structuredClone(known);
      // Without a native ID only a sole record without an ID is this Goal's
      // (findGoalAssigner); any other record at this time may be another
      // Goal's of the same second: unresolved, and nothing is bound beside it.
      if (goalId === undefined && this.assignersAt(threadId, goalCreatedAt).length > 0) {
        return { threadId, goalCreatedAt, unrouted: 'ambiguous_assigner' };
      }
      // A record bound before Goal IDs were stored belongs to the first Goal
      // with an ID observed at its creation time; it is adopted, sender and
      // all, rather than rebound from whoever has written to the thread since.
      // Once any record at that time carries an ID, a later Goal created in
      // the same second never adopts it.
      const legacy = this.adoptableGoalAssigner(threadId, goalCreatedAt, goalId);
      if (legacy) {
        legacy.goalId = goalId;
        try { await this.save(); } catch (error) { delete legacy.goalId; throw error; }
        return structuredClone(legacy);
      }
      // A record without an ID that cannot be shown to be this Goal's: it may
      // be this Goal's assigner, or another same-second Goal's. Unresolved,
      // and nothing is bound from later senders.
      if (goalId !== undefined && this.assignersAt(threadId, goalCreatedAt).some(item => item.goalId === undefined)) {
        return { threadId, goalCreatedAt, goalId, unrouted: 'ambiguous_assigner' };
      }
      const inputs = this.entries.filter((entry): entry is OutcomeReturn | CreatedTurnReturn =>
        (entry.kind === undefined || entry.kind === 'created_turn') &&
        entry.threadId === threadId);
      if (!inputs.length) return null;
      const unresolved: GoalAssigner = { threadId, goalCreatedAt, ...(goalId && { goalId }),
        unrouted: 'ambiguous_assigner' };
      // First seen long after its creation: whoever wrote to the thread since
      // did not create it. Unresolved and not recorded.
      if (this.now() / 1000 - goalCreatedAt > GOAL_ASSIGNER_BIND_WINDOW_S) {
        console.info(`[goal-notices] assigner unresolved threadId=${threadId} goalCreatedAt=${goalCreatedAt} ` +
          'reason=first_seen_late');
        return unresolved;
      }
      const threaded = (list: Array<OutcomeReturn | CreatedTurnReturn>) => {
        const senders = new Map<string, SubmissionSender>();
        for (const { sender } of list) {
          if (sender.thread) senders.set(JSON.stringify([sender.computer, sender.thread]), sender);
        }
        return [...senders.values()];
      };
      const ofTurn = turnId ? threaded(inputs.filter(entry => entry.turnId === turnId)) : [];
      const all = threaded(inputs);
      const identity = { threadId, goalCreatedAt, ...(goalId && { goalId }) };
      const record: GoalAssigner = ofTurn.length === 1
        ? { ...identity, sender: { ...ofTurn[0]! }, source: 'turn' }
        : all.length === 1 ? { ...identity, sender: { ...all[0]! }, source: 'sole_sender' }
          : { ...identity, unrouted: all.length ? 'ambiguous_assigner' : 'no_assigner' };
      let dropped: { record: GoalAssigner; index: number } | undefined;
      if (this.assigners.length >= GOAL_ASSIGNER_LIMIT) {
        const index = this.evictableGoalAssigner();
        if (index < 0) {
          // Every record is a live Goal's: none is given up for a new one.
          console.info(`[goal-notices] assigner unresolved threadId=${threadId} goalCreatedAt=${goalCreatedAt} ` +
            'reason=assigner_store_full');
          return unresolved;
        }
        dropped = { record: this.assigners[index]!, index };
        this.assigners.splice(index, 1);
      }
      this.assigners.push(record);
      try { await this.save(); } catch (error) {
        this.assigners.splice(this.assigners.indexOf(record), 1);
        if (dropped) this.assigners.splice(dropped.index, 0, dropped.record);
        throw error;
      }
      return structuredClone(record);
    });
  }

  /** A retrying input cannot establish who originally assigned a Goal. */
  existingGoalAssigner(threadId: string, goalCreatedAt: number, goalId?: string): GoalAssigner | null {
    const known = this.findGoalAssigner(threadId, goalCreatedAt, goalId) ??
      this.adoptableGoalAssigner(threadId, goalCreatedAt, goalId);
    if (known) return structuredClone(known);
    const atTime = this.assignersAt(threadId, goalCreatedAt);
    if (goalId === undefined) return atTime.length > 0 ? { threadId, goalCreatedAt, unrouted: 'ambiguous_assigner' } : null;
    return atTime.some(item => item.goalId === undefined)
      ? { threadId, goalCreatedAt, goalId, unrouted: 'ambiguous_assigner' } : null;
  }

  /** The record to give up for a new one: the oldest of a Goal superseded by
   * a later Goal recorded on its thread, else the oldest of a Goal last
   * reported complete; -1 when every record may still be a live Goal's. */
  private evictableGoalAssigner(): number {
    const superseded = this.assigners.findIndex(item => this.assigners.some(other =>
      other.threadId === item.threadId && other.goalCreatedAt > item.goalCreatedAt));
    if (superseded >= 0) return superseded;
    return this.assigners.findIndex(item => {
      for (let index = this.entries.length - 1; index >= 0; index--) {
        const entry = this.entries[index]!;
        if (entry.kind === 'goal' && entry.threadId === item.threadId && entry.goal.createdAt === item.goalCreatedAt &&
            (item.goalId === undefined || entry.goal.goalId === undefined || entry.goal.goalId === item.goalId)) {
          return entry.goal.status === 'complete';
        }
      }
      return false;
    });
  }

  private assignersAt(threadId: string, goalCreatedAt: number): GoalAssigner[] {
    return this.assigners.filter(item => item.threadId === threadId && item.goalCreatedAt === goalCreatedAt);
  }

  /** The record of exactly this Goal. Without a native ID (an old runtime or
   * a failed revision read) only the sole record at that creation time,
   * legacy or not; never a choice between Goals of the same second. */
  private findGoalAssigner(threadId: string, goalCreatedAt: number, goalId?: string): GoalAssigner | undefined {
    const atTime = this.assignersAt(threadId, goalCreatedAt);
    return goalId === undefined ? atTime.length === 1 && atTime[0]!.goalId === undefined ? atTime[0] : undefined
      : atTime.find(item => item.goalId === goalId);
  }

  /** The legacy record (no native ID) a Goal with an ID adopts: only when
   * it is provably that Goal's (see LEGACY_ASSIGNER_PROOF_BEFORE) and is the
   * sole record at that creation time. */
  private adoptableGoalAssigner(threadId: string, goalCreatedAt: number, goalId?: string): GoalAssigner | undefined {
    if (goalId === undefined || !(goalCreatedAt < LEGACY_ASSIGNER_PROOF_BEFORE)) return undefined;
    const atTime = this.assignersAt(threadId, goalCreatedAt);
    return atTime.length === 1 && atTime[0]!.goalId === undefined ? atTime[0] : undefined;
  }

  /**
   * Releases between Goal IDs being added to assigner records and legacy
   * records being adopted bound a second, ID-keyed record for a Goal that
   * already had one, from the thread's later senders: unrouted, or with a
   * sender that did not assign it. For a Goal created before
   * LEGACY_ASSIGNER_PROOF_BEFORE, when the legacy record (with a sender) and
   * exactly one ID-keyed record are all there is at that time, the legacy
   * record is that Goal's original binding: the ID-keyed record takes its
   * sender and the legacy record is removed. With two or more ID-keyed
   * records nothing is changed. Idempotent; true when something changed.
   */
  private repairGoalAssigners(): boolean {
    let changed = false;
    for (const legacy of [...this.assigners]) {
      if (legacy.goalId !== undefined || !('sender' in legacy)) continue;
      // Only a record provably bound to the one Goal of that creation time.
      if (!(legacy.goalCreatedAt < LEGACY_ASSIGNER_PROOF_BEFORE)) continue;
      const others = this.assignersAt(legacy.threadId, legacy.goalCreatedAt).filter(item => item !== legacy);
      const first = others[0];
      if (others.length !== 1 || !first || first.goalId === undefined) continue;
      // The legacy record is that Goal's original binding; a record bound
      // later from the thread's senders, unrouted or with another sender, is
      // replaced by it.
      const repaired: GoalAssigner = { threadId: first.threadId, goalCreatedAt: first.goalCreatedAt,
        goalId: first.goalId, sender: { ...legacy.sender }, source: legacy.source };
      const from = 'sender' in first ? (first.sender.thread ?? first.sender.computer).slice(0, 8) : first.unrouted;
      this.assigners[this.assigners.indexOf(first)] = repaired;
      this.assigners.splice(this.assigners.indexOf(legacy), 1);
      console.info(`[goal-notices] repaired assigner threadId=${legacy.threadId} goalId=${first.goalId} ` +
        `from=${from} to=${(legacy.sender.thread ?? legacy.sender.computer).slice(0, 8)}`);
      changed = true;
    }
    return changed;
  }

  /** Threads with a recorded sender, most recently attributed first. */
  recentSenderThreads(limit: number): string[] {
    const threads: string[] = [];
    for (let index = this.entries.length - 1; index >= 0 && threads.length < limit; index--) {
      const entry = this.entries[index]!;
      if ((entry.kind === undefined || entry.kind === 'created_turn') && entry.threadId !== null &&
          !threads.includes(entry.threadId)) {
        threads.push(entry.threadId);
      }
    }
    return threads;
  }

  /** The last Goal notice recorded for a thread, delivered or not. */
  lastGoalNotice(threadId: string): GoalNotice | null {
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!;
      if (entry.kind === 'goal' && entry.threadId === threadId) return { ...entry.goal };
    }
    return null;
  }

  /** Whether the last Goal notice recorded for a thread had no recipient. */
  lastGoalNoticeUnrouted(threadId: string): boolean {
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!;
      if (entry.kind === 'goal' && entry.threadId === threadId) return entry.status === 'unrouted';
    }
    return false;
  }

  onGoalRoom(listener: () => void): () => void {
    this.roomListener = listener;
    return () => { if (this.roomListener === listener) this.roomListener = undefined; };
  }

  private room(entries: StoredEntry[]): number {
    return Math.max(0, OUTCOME_RETURN_LIMIT - entries.filter(e => this.owesDelivery(e, entries)).length);
  }

  /** Snapshot under the durability fence. Native reads happen outside it. */
  refusedGoals(): Promise<{ rows: GoalRefusal[]; room: number }> {
    return this.exclusive(async () => ({ rows: structuredClone(this.refused), room: this.room(this.entries) }));
  }

  async forgetRefusal(token: string): Promise<void> {
    await this.exclusive(async () => {
      const next = this.refused.filter(row => row.token !== token);
      if (next.length !== this.refused.length) await this.commitGoals(this.entries, next);
    });
  }

  /** A clear or newer live Goal can arrive even while all slots are owed.
   * Order cancellation with any already-started refusal write. */
  async supersedeRefusal(threadId: string, goal?: Pick<GoalNotice, 'createdAt' | 'goalId' | 'status'>): Promise<void> {
    await this.exclusive(async () => {
      const row = this.refused.find(r => r.threadId === threadId);
      if (!row || (goal && row.notice.status === goal.status && row.notice.createdAt === goal.createdAt &&
          (!goal.goalId || row.notice.goalId === goal.goalId))) return;
      await this.commitGoals(this.entries, this.refused.filter(r => r !== row));
    });
  }

  private matchesBinding(threadId: string, goal: GoalNotice, sender: SubmissionSender): boolean {
    const bound = this.findGoalAssigner(threadId, goal.createdAt, goal.goalId);
    return !!bound && 'sender' in bound && bound.sender.computer === sender.computer &&
      bound.sender.thread === sender.thread;
  }

  /** The refusal and its admitted replacement must never coexist on disk. */
  private async commitGoals(entries: StoredEntry[], refused: GoalRefusal[]): Promise<void> {
    await this.save(entries, () => { this.unconfirmedGoalState = { entries, refused }; }, refused);
    this.entries = entries;
    this.refused = refused;
    this.unconfirmedGoalState = undefined;
  }

  /** Record a Goal notice: pending delivery to its assigner, or unrouted
   * (kept for visibility, never delivered). Idempotent on its ID; false when
   * the store is full of undelivered entries. `perRecipient` gives each
   * recipient of the same change its own entry. */
  async noticeGoal(threadId: string, route: { sender: SubmissionSender } | { unrouted: GoalUnroutedReason },
    goal: GoalNotice, options: GoalRecordOptions = {}): Promise<boolean> {
    const checked = 'sender' in route ? parseSubmissionSender(route.sender) : null;
    if (('sender' in route ? !checked : !GOAL_UNROUTED_REASONS.includes(route.unrouted)) || !validGoalNotice(goal)) {
      throw new Error('Invalid Goal notice');
    }
    // One change told to several recipients needs one entry, and one ID, per recipient.
    const boundRevision = goal.reason === 'resume_bound_reached' && goal.goalId !== undefined &&
      Number.isInteger(goal.missionRevision) && Number.isInteger(goal.lifecycleRevision);
    const id = checked && (options.perRecipient || boundRevision)
      ? recipientGoalNoticeId(goalNoticeId(threadId, goal), checked)
      : boundRevision && 'unrouted' in route
        ? unroutedBoundNoticeId(goalNoticeId(threadId, goal), route.unrouted)
        : goalNoticeId(threadId, goal);
    return this.exclusive(async () => {
      const held = this.refused.find(row => row.threadId === threadId);
      const rest = this.refused.filter(row => row !== held);
      // A startup-era live refresh must not bypass the refusal fence with a
      // fallback timestamp, an unverified revision or a different recipient.
      // A newer exact revision may supersede the original after settling.
      const unboundRefresh = !checked && !goal.goalId && goal.inputId === undefined;
      if (held && (options.retainOnFull || unboundRefresh) && !options.recovery && held.notice.createdAt === goal.createdAt &&
          held.notice.status === goal.status && (!goal.goalId || goal.goalId === held.notice.goalId) &&
          (!checked || !goal.goalId || goal.missionRevision === undefined || goal.lifecycleRevision === undefined ||
           checked.computer !== held.sender.computer || checked.thread !== held.sender.thread ||
           !this.matchesBinding(threadId, goal, checked) ||
           (held.notice.missionRevision === goal.missionRevision &&
            held.notice.lifecycleRevision === goal.lifecycleRevision))) {
        throw new Error('Exact Goal refusal already retained');
      }
      if (options.recovery) {
        if (!held || held.token !== options.recovery.token || !checked ||
            !this.matchesBinding(threadId, goal, checked) || !options.recovery.current()) return false;
        if (held.notice.goalId === goal.goalId && (held.sender.computer !== checked.computer ||
            held.sender.thread !== checked.thread)) return false;
        if (options.recovery.successor ? !supersedesGoalRefusal(held.notice, goal) :
            held.perRecipient !== !!options.perRecipient || !isDeepStrictEqual(held.notice, goal)) return false;
      }
      if (this.entries.some(entry => entry.id === id ||
        entry.kind === 'goal' && entry.threadId === threadId && sameBoundRevision(entry.goal, goal) &&
        sameGoalRecipient(entry, checked ? { sender: checked } : route))) {
        if (options.recovery) await this.commitGoals(this.entries, rest);
        return true;
      }
      const next = [...this.entries];
      if (!this.makeRoom(next)) {
        if (options.retainOnFull && !options.recovery && checked && rest.length < GOAL_ASSIGNER_LIMIT &&
            this.matchesBinding(threadId, goal, checked)) {
          const row = { threadId, sender: checked, notice: { ...goal }, token: randomUUID(),
            perRecipient: !!options.perRecipient };
          if (validGoalRefusal(row)) await this.commitGoals(this.entries, [...rest, row]);
        }
        return false;
      }
      const at = new Date(this.now()).toISOString();
      next.push(checked
        ? { kind: 'goal', id, threadId, sender: checked, goal: { ...goal }, status: 'pending', attempts: 0,
          nextAttemptAt: at, createdAt: at, updatedAt: at }
        : { kind: 'goal', id, threadId, unrouted: (route as { unrouted: GoalUnroutedReason }).unrouted,
          goal: { ...goal }, status: 'unrouted', attempts: 0, createdAt: at, updatedAt: at });
      await this.commitGoals(next, options.recovery || options.retainOnFull ? rest : this.refused);
      return true;
    });
  }

  list(): OutcomeReturnView[] {
    return this.entries.map((entry): OutcomeReturnView => {
      const { id, attempts, nextAttemptAt, updatedAt } = entry;
      if (entry.kind === undefined) {
        return { id, threadId: entry.threadId, turnId: entry.turnId, sender: { ...entry.sender },
          clientUserMessageId: entry.clientUserMessageId, status: this.effectiveStatus(entry), outcome: entry.outcome, admission: entry.admission, reply: entry.reply,
          ...(entry.result !== undefined && { result: entry.result }),
          ...(entry.notice !== undefined && { notice: { ...entry.notice } }),
          ...(entry.coalescedInto !== undefined && { coalescedInto: entry.coalescedInto }),
          ...(entry.coalesced !== undefined && { coalesced: structuredClone(entry.coalesced) }),
          attempts, nextAttemptAt, updatedAt };
      }
      if (entry.kind === 'created_turn') return { kind: 'created_turn', origin: 'create', id,
        threadId: entry.threadId, turnId: entry.turnId, sender: { ...entry.sender }, status: entry.status,
        outcome: entry.outcome, lastAgentMessageItemId: entry.lastAgentMessageItemId,
        ...(entry.result !== undefined && { result: entry.result }),
        ...(entry.notice !== undefined && { notice: { ...entry.notice } }), attempts, nextAttemptAt, updatedAt };
      const base = { kind: 'goal' as const, id, threadId: entry.threadId, goal: { ...entry.goal },
        attempts, nextAttemptAt, updatedAt };
      return entry.status === 'unrouted'
        ? { ...base, unrouted: entry.unrouted, status: entry.status }
        : { ...base, sender: { ...entry.sender }, status: entry.status };
    });
  }

  /** A coalesced entry has no delivery of its own: it is delivered only once
   * its carrier is, failed once its carrier finally failed (it is never sent
   * again), and pending until then. A carrier that is no longer stored (never
   * dropped before its coalesced entries, which are older) gives `failed`,
   * since no receipt can be shown. */
  private effectiveStatus(entry: OutcomeReturn, entries = this.entries): OutcomeReturnStatus {
    if (entry.status !== 'coalesced') return entry.status;
    const carrier = entries.find(item => item.id === entry.coalescedInto);
    if (!carrier || carrier.kind !== undefined || carrier.status === 'failed') return 'failed';
    return carrier.status === 'delivered' ? 'delivered' : 'pending';
  }

  /** True while an entry still owes delivery of its return or its notice; a
   * coalesced entry while its carrier does. */
  private owesDelivery(entry: StoredEntry, entries = this.entries): boolean {
    if (entry.kind === undefined && entry.status === 'coalesced') return this.effectiveStatus(entry, entries) === 'pending';
    return owesDelivery(entry);
  }

  /** Drop the oldest delivered, failed or unrouted entry that owes no
   * unanswered notice while the store is full. */
  private makeRoom(entries = this.entries): boolean {
    while (entries.length >= OUTCOME_RETURN_LIMIT) {
      const index = entries.findIndex(entry => !this.owesDelivery(entry, entries));
      if (index < 0) {
        if (!this.refusalLogged) {
          console.error('[Outcome returns] Store is full of undelivered outcomes; new outcomes are not recorded.');
          this.refusalLogged = true;
        }
        return false;
      }
      entries.splice(index, 1);
    }
    return true;
  }

  /** One delivery pass over due pending entries (the timer tick). */
  deliverDue(): Promise<void> {
    this.delivering ??= this.deliverPass().finally(() => { this.delivering = undefined; });
    return this.delivering;
  }

  private async deliverPass(): Promise<void> {
    const argv = this.argv;
    if (!argv || this.stopping) return;
    if (!(await this.goalCustodyReady())) return;
    const isDue = (at?: string) => !at || Date.parse(at) <= this.now();
    // A return is sent before its own unanswered notice.
    const due: Array<{ id: string; notice: boolean }> = [];
    for (const entry of this.entries) {
      if (entry.status === 'pending' && isDue(entry.nextAttemptAt)) due.push({ id: entry.id, notice: false });
      if (entry.kind !== 'goal' && entry.notice?.status === 'pending' && isDue(entry.notice.nextAttemptAt)) {
        due.push({ id: entry.id, notice: true });
      }
    }
    for (const { id, notice } of due) {
      if (this.stopping) return;
      const entry = this.entries.find(item => item.id === id);
      if (!entry) continue;
      let payload: OutcomeReturnPayload;
      if (notice) {
        if (entry.kind === 'goal' || entry.notice?.status !== 'pending' || entry.turnId === null ||
            (entry.outcome !== 'completed' && entry.outcome !== 'interrupted')) continue;
        const fields = { returnId: entry.id, threadId: entry.threadId, turnId: entry.turnId,
          clientUserMessageId: entry.clientUserMessageId, outcome: entry.outcome };
        payload = { version: 1, kind: 'unanswered', id: unansweredNoticeId(entry.id), returnId: entry.id,
          to: { ...entry.sender }, from: { threadId: entry.threadId, turnId: entry.turnId },
          clientUserMessageId: entry.clientUserMessageId, outcome: entry.outcome,
          summary: unansweredNoticeSummary(fields) };
      } else if (entry.kind === undefined) {
        // Before its first send a return is marked on disk, in the same step
        // that finds it pending, so no later input regroups it into another
        // carrier, even after a timeout, a failed send or a restart. If that
        // write fails, nothing is sent.
        const turn = await this.exclusive(async () => {
          const found = this.entries.find(item => item.id === id);
          if (!found || found.kind !== undefined || found.status !== 'pending') return null;
          if (!sendStarted(found)) {
            found.sendStartedAt = new Date(this.now()).toISOString();
            try { await this.save(); } catch (error) {
              delete found.sendStartedAt;
              console.error('[Outcome returns] Could not record a send before it started; not sent.',
                error instanceof Error ? error.message : error);
              return null;
            }
          }
          const fitted = fitTurnPayload(turnPayloadBase(found), found.summary ?? '', found.coalesced);
          if (!fitted) {
            // Never sent, never retried: no later attempt could make it fit.
            console.error('[Outcome returns] A return cannot fit the receiver limits; it is marked failed unsent.');
            found.status = 'failed';
            delete found.nextAttemptAt;
            found.updatedAt = new Date(this.now()).toISOString();
            await this.save();
          }
          return fitted;
        });
        if (!turn) continue;
        payload = turn;
      } else {
        if (entry.status !== 'pending') continue;
        payload = entry.kind === 'goal'
          ? { version: 1, kind: 'goal', id: entry.id, to: { ...entry.sender }, from: { threadId: entry.threadId },
            goal: { ...entry.goal }, summary: goalNoticeSummary(entry.threadId, entry.goal) }
          : { version: 1, kind: 'created_turn', origin: 'create', id: entry.id, to: { ...entry.sender },
            from: { threadId: entry.threadId, ...(entry.turnId !== null ? { turnId: entry.turnId } : {}) },
            clientUserMessageId: entry.clientUserMessageId, outcome: entry.outcome ?? 'failed' };
      }
      const delivered = await this.run(argv, payload);
      if (this.stopping && !delivered) return;
      await this.exclusive(async () => {
        const found = this.entries.find(item => item.id === id);
        const current = notice ? (found && found.kind !== 'goal' ? found.notice : undefined) : found;
        if (!found || !current || current.status !== 'pending') return;
        const now = this.now();
        current.updatedAt = new Date(now).toISOString();
        if (delivered) {
          current.status = 'delivered';
          if (!notice && found.kind === undefined) delete found.summary;
          delete current.nextAttemptAt;
        } else {
          current.attempts += 1;
          if (current.attempts >= OUTCOME_MAX_ATTEMPTS) {
            current.status = 'failed';
            delete current.nextAttemptAt;
          } else {
            current.nextAttemptAt = new Date(now + outcomeRetryDelayMs(current.attempts)).toISOString();
          }
        }
        await this.save();
      });
    }
  }

  private run(argv: string[], payload: OutcomeReturnPayload): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.child = undefined;
        resolve(ok);
      };
      let child: ChildProcess;
      try { child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] }); }
      catch { done(false); return; }
      this.child = child;
      timer = setTimeout(() => { child.kill('SIGKILL'); done(false); }, this.commandTimeoutMs);
      child.on('error', () => done(false));
      child.on('close', code => done(code === 0));
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(JSON.stringify(payload));
    });
  }

  /** Check every turn still watched once (at startup and on the re-check interval). */
  private async reconcileWatching(): Promise<void> {
    if (!(await this.goalCustodyReady())) return;
    const turns = new Map<string, { threadId: string; turnId: string }>();
    for (const entry of this.entries) {
      if ((entry.kind === undefined || entry.kind === 'created_turn') && entry.status === 'watching' &&
          entry.threadId !== null && entry.turnId !== null) {
        turns.set(turnKey(entry.threadId, entry.turnId), { threadId: entry.threadId, turnId: entry.turnId });
      }
    }
    await Promise.all([...turns.values()].map(({ threadId, turnId }) => this.checkEnded(threadId, turnId)));
    await this.expireCreatedWatches();
  }

  /** A native terminal read can be unavailable indefinitely. Close that
   * bounded uncertainty without inventing completed or a message pointer. */
  private async expireCreatedWatches(): Promise<void> {
    await this.exclusive(async () => {
      const due = this.entries.filter((entry): entry is CreatedTurnReturn => entry.kind === 'created_turn' &&
        entry.status === 'watching' && this.now() - Date.parse(entry.createdAt) >= CREATED_WATCH_MAX_AGE_MS);
      if (!due.length) return;
      const at = new Date(this.now()).toISOString();
      for (const entry of due) Object.assign(entry, { status: 'pending', outcome: 'unknown',
        lastAgentMessageItemId: null, result: 'unknown', nextAttemptAt: at, updatedAt: at });
      await this.save();
    });
  }

  /** One read of whether a turn ended; never throws, and the caller waits for
   * it only up to the read bound. A turn has at most one read outstanding,
   * until that read itself settles: a caller during one shares it, and a hung
   * runtime is not sent another read for the turn on every re-check. */
  private checkEnded(threadId: string, turnId: string): Promise<void> {
    const key = turnKey(threadId, turnId);
    let check = this.checks.get(key);
    if (!check) {
      const read = this.readEnded(threadId, turnId)
        .finally(() => { if (this.checks.get(key) === read) this.checks.delete(key); });
      this.checks.set(key, read);
      check = read;
    }
    return this.bounded(check);
  }

  private async readEnded(threadId: string, turnId: string): Promise<void> {
    const readTurn = this.options.readTurn;
    if (!readTurn || this.stopping) return;
    try {
      const ended = await readTurn(threadId, turnId);
      // `null` when the read carried no items: this call never reads again itself.
      if (ended && !this.stopping) {
        await this.turnEnded(threadId, turnId, ended.outcome, ended.summary, ended.items ?? null,
          ended.terminalOutcome ?? ended.outcome);
      }
    } catch {
      // Read again on the re-check interval; a live notification still counts.
    }
  }

  /** Wait for a check at most the read bound. */
  private async bounded(check: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([check, new Promise<void>(resolve => {
        timer = setTimeout(resolve, this.options.readTimeoutMs ?? RECONCILE_TIMEOUT_MS);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  private async save(entries = this.entries, onReplaced?: () => void, refused = this.refused): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ version: 2, entries,
      goalAssigners: this.assigners, ...(refused.length > 0 && { refusedGoals: refused }) })); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temp, this.file);
    onReplaced?.();
    await this.syncDirectory();
    this.observeRoom(entries, refused);
  }

  /** Only a durable increase in reusable slots is a recovery signal. Never
   * wait on native reads or listeners while holding the store write chain. */
  private observeRoom(entries: StoredEntry[], refused: GoalRefusal[]): void {
    const room = refused.length ? this.room(entries) : 0;
    const released = room > this.lastRoom;
    this.lastRoom = room;
    if (released && !this.stopping) queueMicrotask(() => this.roomListener?.());
  }

  private async syncDirectory(): Promise<void> {
    const directory = await open(path.dirname(this.file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }

  /** Retry through the ordinary delivery and reconciliation intervals. Do
   * not give a custody refusal the meaning of an empty, writable store. */
  private async goalCustodyReady(): Promise<boolean> {
    if (!this.unconfirmedGoalState) return true;
    try { await this.exclusive(async () => {}); }
    catch (error) {
      if (this.unconfirmedGoalState) return false;
      throw error; // Confirmation succeeded, but a deferred repair failed.
    }
    return true;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      // No subsequent writer may replace visible bytes until the earlier
      // admission has been confirmed. A failed check leaves it unsendable.
      if (this.unconfirmedGoalState) {
        const staged = this.unconfirmedGoalState;
        await this.syncDirectory();
        this.entries = staged.entries;
        this.refused = staged.refused;
        this.unconfirmedGoalState = undefined;
        if (staged.startupAssigners) {
          this.assigners = staged.startupAssigners;
          if (this.repairGoalAssigners()) await this.save();
        }
        this.observeRoom(this.entries, this.refused);
      }
      return await fn();
    } finally { release(); }
  }
}
