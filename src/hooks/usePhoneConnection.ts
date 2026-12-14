import { useEffect, useRef, useState } from 'react';
import * as ipc from '@/ipc';
import type { PhoneCommand, PhoneStatus } from '../../shared/types/primaryPhone';

export function usePhoneConnection() {
  const bridge = 'primaryDesktop' in ipc ? ipc.primaryDesktop : undefined;
  const [status, setStatus] = useState<PhoneStatus>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef(0);
  const pending = useRef<string | null>(null);
  const invite = status?.invitation;

  useEffect(() => () => {
    current.current++;
    if (pending.current) void bridge?.phone({ action: 'hide', id: pending.current }).catch(() => {});
    pending.current = null;
  }, [bridge]);

  async function run(command: PhoneCommand) {
    if (!bridge) return;
    const seq = ++current.current;
    setBusy(true);
    setNote('');
    try {
      if (pending.current) {
        await bridge.phone({ action: 'hide', id: pending.current });
        pending.current = null;
      }
      if (seq !== current.current) return;
      const result = await bridge.phone(command);
      if (seq !== current.current) {
        if (result.invitation) await bridge.phone({ action: 'hide', id: result.invitation.id });
        return;
      }
      pending.current = result.invitation?.id ?? null;
      setStatus(result);
    } catch {
      setStatus(undefined);
      setNote('Connection update not confirmed. Check the desktop and refresh.');
    } finally { if (seq === current.current) setBusy(false); }
  }

  useEffect(() => {
    if (!invite) return;
    const timer = setTimeout(() => {
      setStatus(prev => prev && { ...prev, invitation: undefined });
      setNote('Link expired. Refresh to check connected phones.');
    }, Math.max(0, Date.parse(invite.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [invite]);

  return { bridge, status, note, setNote, busy, invite, run };
}
