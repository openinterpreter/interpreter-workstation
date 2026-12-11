import { useCallback, useMemo, useState } from 'react';
import { useScheduledTasksPolling } from '../hooks/useScheduledTasksPolling';
import { CalendarClock, Clock, MessageSquare, Pause, Play, Plus, Trash2, X } from 'lucide-react';
import { getApiUrl } from '@/ipc';
import { Button } from './ui/button';
import { TooltipWrapper } from './ui/tooltip-wrapper';

export interface ScheduledTaskItem {
  id: string;
  threadId: string;
  kind: 'schedule' | 'command';
  message?: string;
  at?: string;
  everyMs?: number;
  dailyAt?: string;
  timeZone?: string;
  status: 'waiting' | 'running' | 'delivered' | 'error' | 'cancelled';
  nextAt?: string;
  error?: string;
  paused?: boolean;
  sequence?: number;
}

type FilterMode = 'active' | 'paused' | 'all';
type RepeatMode = 'daily' | 'interval' | 'once';

function defaultLocalDatetimeValue(offsetMinutes = 60): string {
  const target = new Date(Date.now() + offsetMinutes * 60_000);
  return new Date(target.getTime() - target.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}

function formatIntervalLabel(everyMs: number): string {
  const minutes = Math.round(everyMs / 60_000);
  if (minutes < 60) return `Every ${minutes}m`;
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return hours === 1 ? 'Hourly' : `Every ${hours}h`;
  return `Every ${hours.toFixed(1)}h`;
}

function formatCadence(item: ScheduledTaskItem): string {
  if (item.dailyAt) {
    return `Daily · ${item.dailyAt}${item.timeZone ? ` (${item.timeZone})` : ''}`;
  }
  if (item.everyMs) {
    return formatIntervalLabel(item.everyMs);
  }
  return 'One-time';
}

function formatNextRun(nextAt?: string): string {
  if (!nextAt) return 'Completed';
  const date = new Date(nextAt);
  if (!Number.isFinite(date.getTime())) return 'Pending';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function ScheduledTasksView({ onAfterOpenThread }: { onAfterOpenThread?: () => void }) {
  const [schedules, setSchedules] = useState<ScheduledTaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>('active');
  const [showCreate, setShowCreate] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Create form state
  const [prompt, setPrompt] = useState('');
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('daily');
  const [dailyAt, setDailyAt] = useState('09:00');
  const [timeZone, setTimeZone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  );
  const [intervalMinutes, setIntervalMinutes] = useState('60');
  const [onceAt, setOnceAt] = useState(() => defaultLocalDatetimeValue(60));
  const [formError, setFormError] = useState<string | null>(null);

  const loadSchedules = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true);
    try {
      const response = await fetch(await getApiUrl('/api/agent/wake-sources/schedules'), {
        credentials: 'include',
      });
      if (!response.ok) {
        throw new Error(`Failed to load schedules (${response.status})`);
      }
      const data = await response.json() as { schedules?: ScheduledTaskItem[] };
      setSchedules(Array.isArray(data.schedules) ? data.schedules : []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load scheduled tasks.');
    } finally {
      setLoading(false);
    }
  }, []);

  useScheduledTasksPolling(loadSchedules);

  const counts = useMemo(() => {
    const active = schedules.filter((s) => !s.paused && s.status !== 'cancelled').length;
    const paused = schedules.filter((s) => Boolean(s.paused) && s.status !== 'cancelled').length;
    return { active, paused, all: schedules.length };
  }, [schedules]);

  const visibleSchedules = useMemo(() => {
    if (filter === 'active') return schedules.filter((s) => !s.paused && s.status !== 'cancelled');
    if (filter === 'paused') return schedules.filter((s) => Boolean(s.paused));
    return schedules;
  }, [filter, schedules]);

  const handleCreate = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setFormError('Describe what should run on this schedule.');
      return;
    }

    setSubmitting(true);
    setFormError(null);
    try {
      const payload: Record<string, unknown> = {
        message: trimmedPrompt,
      };
      if (repeatMode === 'daily') {
        payload.dailyAt = dailyAt;
        payload.timeZone = timeZone.trim() || 'UTC';
      } else if (repeatMode === 'interval') {
        const mins = Math.max(1, Number(intervalMinutes) || 60);
        payload.at = new Date(Date.now() + mins * 60_000).toISOString();
        payload.everyMs = mins * 60_000;
      } else {
        const parsed = new Date(onceAt);
        if (!Number.isFinite(parsed.getTime())) {
          setFormError('Choose a valid date and time.');
          setSubmitting(false);
          return;
        }
        payload.at = parsed.toISOString();
      }

      const response = await fetch(await getApiUrl('/api/agent/wake-sources/schedules'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `Failed to create schedule (${response.status})`);
      }

      setPrompt('');
      setShowCreate(false);
      await loadSchedules(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save schedule.');
    } finally {
      setSubmitting(false);
    }
  }, [dailyAt, intervalMinutes, loadSchedules, onceAt, prompt, repeatMode, timeZone]);

  const handleTogglePause = useCallback(async (item: ScheduledTaskItem) => {
    setBusyId(item.id);
    try {
      const action = item.paused ? 'resume' : 'pause';
      const response = await fetch(
        await getApiUrl(`/api/agent/threads/${encodeURIComponent(item.threadId)}/wake-sources/${encodeURIComponent(item.id)}/${action}`),
        { method: 'POST', credentials: 'include' },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `Failed to ${action} schedule`);
      }
      await loadSchedules(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Schedule update failed.');
    } finally {
      setBusyId(null);
    }
  }, [loadSchedules]);

  const handleDelete = useCallback(async (item: ScheduledTaskItem) => {
    setBusyId(item.id);
    try {
      const response = await fetch(
        await getApiUrl(`/api/agent/threads/${encodeURIComponent(item.threadId)}/wake-sources/${encodeURIComponent(item.id)}`),
        { method: 'DELETE', credentials: 'include' },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || 'Failed to cancel schedule');
      }
      await loadSchedules(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel schedule.');
    } finally {
      setBusyId(null);
    }
  }, [loadSchedules]);

  const handleOpenThread = useCallback((item: ScheduledTaskItem) => {
    window.dispatchEvent(new CustomEvent('conversation-history:open', {
      detail: {
        conversationId: item.threadId,
        threadId: item.threadId,
        agentId: `agent-${item.threadId}`,
        title: (item.message ?? '').trim().slice(0, 48) || 'Scheduled session',
      },
    }));
    onAfterOpenThread?.();
  }, [onAfterOpenThread]);

  return (
    <div
      className="mx-auto flex w-full max-w-[var(--oa-content-max)] flex-col gap-6 px-6 py-8"
      data-testid="scheduled-tasks-view"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-ui-title font-semibold tracking-[-0.015em] text-foreground">
            Scheduled
          </h1>
          <p className="mt-1 text-ui-sm text-muted-foreground">
            Recurring and one-time tasks run automatically in their bound session.
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          onClick={() => {
            setFormError(null);
            setShowCreate((prev) => !prev);
          }}
          data-testid="scheduled-new-button"
        >
          {showCreate ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
          <span>{showCreate ? 'Close' : 'New schedule'}</span>
        </Button>
      </div>

      {/* Create card */}
      {showCreate ? (
        <form
          onSubmit={(e) => void handleCreate(e)}
          data-testid="scheduled-create-form"
          className="flex flex-col gap-4 rounded-[12px] p-4"
          style={{
            background: 'var(--oa-bg-subtle)',
            border: 'var(--border-width) solid var(--oa-border)',
          }}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="scheduled-prompt-input" className="text-ui-sm font-medium text-foreground/85">
              Prompt
            </label>
            <textarea
              id="scheduled-prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              placeholder="Summarize my unread inbox and flag anything urgent..."
              className="w-full resize-y rounded-[8px] px-3 py-2 text-ui-sm text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
              style={{
                background: 'var(--oa-bg-input)',
                border: 'var(--border-width) solid var(--oa-border)',
              }}
            />
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-ui-sm font-medium text-foreground/85">Cadence</span>
              <div
                className="flex gap-1 rounded-[8px] p-0.5"
                style={{
                  background: 'var(--oa-bg-input)',
                  border: 'var(--border-width) solid var(--oa-border)',
                }}
              >
                {([
                  { id: 'daily', label: 'Daily' },
                  { id: 'interval', label: 'Interval' },
                  { id: 'once', label: 'One-time' },
                ] as const).map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setRepeatMode(option.id)}
                    className={`rounded-[6px] px-2.5 py-1 text-ui-sm transition-colors ${
                      repeatMode === option.id
                        ? 'bg-[var(--oa-bg-active)] font-medium text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            {repeatMode === 'daily' ? (
              <>
                <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground/85">
                  <span>Time</span>
                  <input
                    type="time"
                    value={dailyAt}
                    onChange={(e) => setDailyAt(e.target.value)}
                    className="h-[var(--oa-control-h-sm)] rounded-[8px] px-2.5 text-ui-sm text-foreground focus:outline-none"
                    style={{
                      background: 'var(--oa-bg-input)',
                      border: 'var(--border-width) solid var(--oa-border)',
                    }}
                  />
                </label>
                <label className="flex min-w-[180px] flex-1 flex-col gap-1.5 text-ui-sm font-medium text-foreground/85">
                  <span>Timezone</span>
                  <input
                    type="text"
                    value={timeZone}
                    onChange={(e) => setTimeZone(e.target.value)}
                    className="h-[var(--oa-control-h-sm)] rounded-[8px] px-2.5 text-ui-sm text-foreground focus:outline-none"
                    style={{
                      background: 'var(--oa-bg-input)',
                      border: 'var(--border-width) solid var(--oa-border)',
                    }}
                  />
                </label>
              </>
            ) : repeatMode === 'interval' ? (
              <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground/85">
                <span>Every (minutes)</span>
                <input
                  type="number"
                  min={1}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(e.target.value)}
                  className="h-[var(--oa-control-h-sm)] w-32 rounded-[8px] px-2.5 text-ui-sm text-foreground focus:outline-none"
                  style={{
                    background: 'var(--oa-bg-input)',
                    border: 'var(--border-width) solid var(--oa-border)',
                  }}
                />
              </label>
            ) : (
              <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground/85">
                <span>Run at</span>
                <input
                  type="datetime-local"
                  value={onceAt}
                  onChange={(e) => setOnceAt(e.target.value)}
                  className="h-[var(--oa-control-h-sm)] rounded-[8px] px-2.5 text-ui-sm text-foreground focus:outline-none"
                  style={{
                    background: 'var(--oa-bg-input)',
                    border: 'var(--border-width) solid var(--oa-border)',
                  }}
                />
              </label>
            )}
          </div>

          {formError ? (
            <div role="alert" className="text-ui-sm text-destructive">
              {formError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowCreate(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitting}
              data-testid="scheduled-submit-button"
            >
              {submitting ? 'Creating...' : 'Create schedule'}
            </Button>
          </div>
        </form>
      ) : null}

      {/* Filter pills */}
      <div className="flex items-center gap-1.5">
        {([
          { id: 'active', label: 'Active', count: counts.active },
          { id: 'paused', label: 'Paused', count: counts.paused },
          { id: 'all', label: 'All', count: counts.all },
        ] as const).map((tab) => (
          <Button
            key={tab.id}
            type="button"
            variant={filter === tab.id ? 'secondary' : 'ghost'}
            size="sm"
            onClick={() => setFilter(tab.id)}
            className={filter === tab.id ? 'bg-[var(--oa-bg-active)] font-medium text-foreground' : 'text-muted-foreground'}
          >
            <span>{tab.label}</span>
            <span className="text-ui-xs text-muted-foreground/80">{tab.count}</span>
          </Button>
        ))}
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-[10px] px-3.5 py-2.5 text-ui-sm text-destructive"
          style={{
            background: 'var(--oa-danger-soft)',
            border: 'var(--border-width) solid var(--oa-danger-border)',
          }}
        >
          {error}
        </div>
      ) : null}

      {/* List */}
      {loading ? (
        <div className="py-12 text-center text-ui-sm text-muted-foreground">
          Loading scheduled tasks...
        </div>
      ) : visibleSchedules.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-2 rounded-[12px] px-6 py-12 text-center"
          style={{
            background: 'var(--oa-bg-subtle)',
            border: 'var(--border-width) solid var(--oa-border)',
          }}
        >
          <CalendarClock className="size-5 text-muted-foreground/70" />
          <div className="text-ui-base font-medium text-foreground">
            {filter === 'paused' ? 'No paused schedules' : 'No scheduled tasks'}
          </div>
          <p className="max-w-[380px] text-ui-sm text-muted-foreground">
            Create a schedule to run an agent prompt daily, on an interval, or at a specific time.
          </p>
        </div>
      ) : (
        <div
          className="overflow-hidden rounded-[12px] [&>*+*]:[border-top:var(--border-width)_solid_var(--oa-border)]"
          style={{
            background: 'var(--oa-bg-subtle)',
            border: 'var(--border-width) solid var(--oa-border)',
          }}
        >
          {visibleSchedules.map((item) => {
            const isBusy = busyId === item.id;
            const statusLabel = item.paused
              ? 'Paused'
              : item.status === 'running'
                ? 'Running'
                : item.status === 'error'
                  ? 'Error'
                  : item.status === 'delivered'
                    ? 'Delivered'
                    : 'Scheduled';
            return (
              <div
                key={`${item.threadId}:${item.id}`}
                data-testid={`scheduled-row-${item.id}`}
                className="flex items-start justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-[var(--oa-bg-hover)]/45"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="text-ui-base font-medium leading-snug text-foreground">
                    {item.message?.trim() || 'Untitled scheduled task'}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-ui-xs text-muted-foreground">
                    <span
                      className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-medium text-foreground/85"
                      style={{
                        background: 'var(--oa-bg-input)',
                        border: 'var(--border-width) solid var(--oa-border)',
                      }}
                    >
                      <Clock className="size-3 text-muted-foreground" />
                      {formatCadence(item)}
                    </span>

                    <span>Next: {formatNextRun(item.nextAt)}</span>

                    <span
                      className={
                        item.status === 'error'
                          ? 'text-destructive'
                          : item.paused
                            ? 'text-muted-foreground/75'
                            : 'text-foreground/75'
                      }
                    >
                      · {statusLabel}
                    </span>
                  </div>

                  {item.error ? (
                    <div className="text-ui-xs text-destructive">
                      {item.error}
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <TooltipWrapper tooltip="Open session" tooltipSide="top">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => handleOpenThread(item)}
                      aria-label="Open session"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <MessageSquare className="size-3.5" />
                      <span className="hidden sm:inline">Session</span>
                    </Button>
                  </TooltipWrapper>

                  {item.status === 'waiting' || item.status === 'running' || item.paused ? (
                    <TooltipWrapper tooltip={item.paused ? 'Resume schedule' : 'Pause schedule'} tooltipSide="top">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={isBusy}
                        onClick={() => void handleTogglePause(item)}
                        aria-label={item.paused ? 'Resume schedule' : 'Pause schedule'}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        {item.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                      </Button>
                    </TooltipWrapper>
                  ) : null}

                  <TooltipWrapper tooltip="Cancel schedule" tooltipSide="top">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={isBusy}
                      onClick={() => void handleDelete(item)}
                      aria-label="Cancel schedule"
                      className="text-muted-foreground hover:bg-[var(--oa-danger-soft)] hover:text-destructive"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </TooltipWrapper>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
