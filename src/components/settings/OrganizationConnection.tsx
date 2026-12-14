import { useState } from 'react';
import { ArrowRight, Building2, ChevronLeft, ExternalLink, UserRound, UsersRound } from 'lucide-react';
import { organizationOrigin } from '../../../shared/organizationOrigin';
import { openOrganization } from '../../ipc';
import { OrganizationRegistration } from './OrganizationRegistration';

const card = 'group flex w-full items-center gap-4 rounded-2xl border border-border bg-background p-4 text-left transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring';
const key = 'workstation.organization.address';
function savedAddress() {
  try { return organizationOrigin(localStorage.getItem(key) ?? '')?.slice(8) ?? ''; }
  catch { return ''; }
}

export function OrganizationConnection({ onNext }: { onNext?: () => void }) {
  const [step, setStep] = useState<'choice' | 'team' | 'join' | 'setup'>(onNext ? 'choice' : 'team');
  const [address, setAddress] = useState(() => onNext ? '' : savedAddress());
  const [remember, setRemember] = useState(() => !onNext && !!savedAddress());
  const [failed, setFailed] = useState(false);
  const [opened, setOpened] = useState(false);
  const origin = organizationOrigin(address);
  const choice = step === 'choice';
  const setup = step === 'setup';
  const option = (Icon: typeof UserRound, title: string, detail: string, action: () => void) =>
    <button type="button" className={card} autoFocus={choice && Icon === UserRound} onClick={action}>
      <span className="rounded-xl bg-muted p-3"><Icon size={20} aria-hidden /></span>
      <span className="flex-1"><span className="block font-medium">{title}</span>
        <span className="mt-1 block text-ui-sm text-muted-foreground">{detail}</span></span>
      <ArrowRight size={17} aria-hidden />
    </button>;
  return <section aria-label="Organization" className="space-y-3 text-ui-base text-foreground">
    {!choice && (onNext || step !== 'team') &&
      <button type="button" className="flex items-center gap-1 text-ui-sm text-muted-foreground"
        onClick={() => { setStep(step === 'team' ? 'choice' : 'team'); setOpened(false); setFailed(false); }}>
        <ChevronLeft size={15} /> Back
      </button>}
    <h2 className={onNext ? 'mb-6 text-center text-2xl font-semibold tracking-tight' : 'text-ui-base font-semibold'}>
      {choice ? 'How will you use Workstation?' : step === 'team' ? 'Team or organization' : setup ? 'Set up an organization' : 'Join a team'}
    </h2>
    {choice ? <>
      {option(UserRound, 'Personal', 'Continue on your own. No team sign-in needed.', () => onNext?.())}
      {option(Building2, 'Team or organization', 'Use a shared workspace or set one up.', () => setStep('team'))}
    </> : step === 'team' ? <>
      {option(UsersRound, address ? 'Open or switch team' : 'Join a team', address || 'Sign in with your organization as a member.', () => setStep('join'))}
      {option(Building2, 'Set up an organization', 'Admin · Verify your domain and manage access.', () => setStep('setup'))}
    </> : <form className="space-y-3" onSubmit={async event => {
      event.preventDefault();
      if (!origin) return;
      setFailed(false);
      try {
        await openOrganization(origin, setup);
        setOpened(true);
        try { if (remember) localStorage.setItem(key, origin); else localStorage.removeItem(key); } catch { /* optional */ }
      } catch { setFailed(true); }
    }}>
      <p className="text-ui-sm text-muted-foreground">{setup
        ? 'Use the Workstation host provisioned for your organization. Your IT administrator must first register the name, identity provider and initial admin. Choosing setup does not grant access.'
        : 'Use the Workstation address from your IT team. Check the host before signing in. Your organization controls your role and access.'}</p>
      <label className="block font-medium">Organization address
        <input className="mt-2 block w-full rounded-xl border border-border bg-background px-3 py-2 font-normal" autoComplete="off"
          spellCheck={false} placeholder="work.example.com" value={address} maxLength={260}
          onChange={e => { setAddress(e.target.value); setOpened(false); setFailed(false); }} />
      </label>
      {address && !origin && <p role="alert">Enter a domain or HTTPS origin without a path or port.</p>}
      {setup && origin && <OrganizationRegistration key={origin} origin={origin} />}
      <label className="flex items-center gap-2 text-ui-sm"><input type="checkbox" checked={remember}
        onChange={e => setRemember(e.target.checked)} /> Remember this address on this device</label>
      <button disabled={!origin} type="submit" className="flex max-w-full items-center gap-2 rounded-xl bg-foreground px-4 py-2 text-background disabled:opacity-40">
        <span className="truncate">{origin ? 'Open ' + origin : 'Connect organization'}</span><ExternalLink size={15} />
      </button>
      {failed && <p role="alert">Could not open the organization. Check the address and try again.</p>}
      {opened && <p role="status">Complete sign-in in the organization window. Your role and session appear there.</p>}
      {onNext && <button type="button" className="text-ui-sm underline" onClick={onNext}>Continue Workstation setup</button>}
    </form>}
  </section>;
}
