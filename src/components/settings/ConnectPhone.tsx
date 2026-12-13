import { usePhoneConnection } from '@/hooks/usePhoneConnection';
import { SettingsRow } from './SettingsSection';

const button = 'rounded-md border px-3 py-1.5 text-ui-sm hover:bg-muted disabled:opacity-50';

export function ConnectPhone() {
  const { bridge, status, note, setNote, busy, invite, run } = usePhoneConnection();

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
