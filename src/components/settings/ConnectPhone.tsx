import { useEffect, useRef, useState } from 'react';
import * as ipc from '@/ipc';
import type { PhoneCommand, PhoneStatus } from '../../../shared/types/primaryPhone';
import { SettingsRow } from './SettingsSection';

const button = 'rounded-md border px-3 py-1.5 text-ui-sm hover:bg-muted disabled:opacity-50';

export function ConnectPhone() {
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

  if (!bridge) return null;
  return <SettingsRow label="Connect iPhone" className="!flex-col !items-stretch !gap-2"
    contentClassName="!w-full !min-w-0" description="Share Primary chat and its interface. Your desktop mode stays the same.">
    <div className="flex flex-col items-start gap-2 text-ui-sm">
      {status?.state === 'offline' && <p>Phone access is offline. A dedicated HTTPS connection is required.</p>}
      {status?.state === 'noPrimary' && <p>Open Primary on this desktop first.</p>}
      {invite && !busy && <>
        <p>Anyone with this private link can read Primary and send messages. Single use, expires at {new Date(invite.expiresAt).toLocaleTimeString()}.</p>
        <img src={invite.image} width="224" height="224" alt="Scan with Interpreter on your iPhone" />
        <button className={button} type="button" onClick={() => {
          void navigator.clipboard.writeText(invite.url).then(() => setNote('Private link copied.'))
            .catch(() => setNote('Copy unavailable. Scan the code instead.'));
        }}>Copy private link</button>
      </>}
      <div className="flex gap-2">
        {status?.state === 'ready' && !invite && <button type="button" className={button} disabled={busy}
          onClick={() => void run({ action: 'reveal' })}>Reveal QR code</button>}
        <button type="button" className={button} disabled={busy} onClick={() => void run({ action: 'status' })}>
          {invite ? 'Hide and invalidate link' : status ? 'Refresh' : 'Manage connection'}
        </button>
      </div>
      {status?.phones.map(phone => <div key={phone.id} className="flex items-center gap-2">
        <span>iPhone · {new Date(phone.createdAt).toLocaleString()} · {phone.id.slice(-4)}</span>
        <button className={button} type="button" disabled={busy}
          onClick={() => void run({ action: 'revoke', id: phone.id })}>Revoke</button>
      </div>)}
      {note && <p role="status">{note}</p>}
    </div>
  </SettingsRow>;
}
