// A thin in-test stand-in for the peer relay hop (`blue agents return` and
// the peer-message route). It applies the same contract: a document becomes
// one message with client ID `outcome-<id>`, delivered only to a thread the
// sending host is granted, through the receiving host's real thread-input
// endpoint, and acknowledged (exit 0) only once that host has admitted it.
// Configuration is read from RELAY_CONFIG at each run.
import { appendFileSync, readFileSync } from 'node:fs';

type Config = { from: string; log: string; duplicate?: boolean; wakeToken: string;
  hosts: Record<string, { base: string; workspace: string }>; grants: Array<[string, string]> };
const config = JSON.parse(readFileSync(process.env.RELAY_CONFIG!, 'utf8')) as Config;
const document = await new Response(Bun.stdin.stream()).text();
const record = JSON.parse(document) as { id: string; kind?: string; to: { computer: string; thread: string };
  from: { threadId: string }; summary?: string; goal?: { status: string; reason: string } };
const clientUserMessageId = `outcome-${record.id}`;
const log = (decision: string) => appendFileSync(config.log, `${JSON.stringify({ id: record.id,
  kind: record.kind ?? 'turn', to: record.to, goal: record.goal, decision })}\n`);
const host = config.hosts[record.to.computer];
if (!host || !config.grants.some(([computer, thread]) => computer === record.to.computer &&
    thread === record.to.thread)) {
  log('denied');
  console.error('scoped peer message rejected (403; target_scope; denied)');
  process.exit(1);
}
const message = record.kind && record.kind !== 'turn'
  ? `[Notice: ${record.kind}] ${record.summary}` : `[Outcome] ${record.summary ?? ''}`;
const submit = () => fetch(`${host.base}/api/agent/tasks`, { method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ threadId: record.to.thread, message, workspace: host.workspace, mode: 'headless',
    clientUserMessageId, sender: { computer: config.from, thread: record.from.threadId } }),
  signal: AbortSignal.timeout(10_000) });
for (let attempt = 0; attempt < (config.duplicate ? 2 : 1); attempt++) {
  const response = await submit().catch(() => null);
  if (response?.status !== 202) { log(`refused-${response?.status ?? 'unreachable'}`); process.exit(75); }
}
const deadline = Date.now() + 20_000;
while (Date.now() < deadline) {
  const custody = await fetch(`${host.base}/api/agent/threads/${record.to.thread}/submissions/` +
    `${clientUserMessageId}/custody`, { headers: { authorization: `Bearer ${config.wakeToken}` },
    signal: AbortSignal.timeout(5_000) }).catch(() => null);
  if (custody?.ok && (await custody.json() as { status?: string }).status === 'admitted') {
    log('admitted');
    process.exit(0);
  }
  await Bun.sleep(100);
}
log('unconfirmed');
process.exit(75);
