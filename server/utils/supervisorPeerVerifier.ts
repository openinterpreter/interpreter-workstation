import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { authorizeSupervisorPeer, type VerifiedSupervisorGrant,
  type SupervisorPeerTarget } from './supervisorPeerScope';
import { encodeSignerProof, parseSignerProof, runSignerCommand, SIGNER_BODY_LIMIT,
  validateProofHeader, validateSignerCommand, type SignerRunner } from './supervisorPeerSigner';

const ASSERTION_HEADER = 'x-interpreter-supervisor-assertion';
/** A remote verifier may be starting from idle; a short deadline turns that
 * into a refusal. The request is refused, never retried, when this elapses. */
const VERIFY_TIMEOUT_MS = 8_000;
/** The local machine-identity read. */
const IDENTITY_TIMEOUT_MS = 4_000;
/** A kept identity is replaced this long before it expires. */
const IDENTITY_REFRESH_MARGIN_MS = 5 * 60_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Expiry stated inside a signed identity, in milliseconds, or null when it
 * cannot be read. Only used to decide how long to keep the identity. */
function identityExpiryMs(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0
      ? payload.exp * 1000 : null;
  } catch { return null; }
}
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export type SupervisorVerifierConfig = Readonly<{
  verifyUrl: string;
  audience: string;
  targetComputer: string;
  /** Optional local request signer argv. When set, its request-bound proof
   * replaces the cloud instance identity and the metadata endpoint is never used. */
  signerCommand?: readonly string[];
  /** The header in which the configured verifier expects that proof. Required
   * with `signerCommand`, and only valid together with it. */
  proofHeader?: string;
}>;

/** This opt-in transport only accepts a grant validated by the enrolled remote
 * verifier using the target machine's own identity. An assertion is not a grant. */
export function createSupervisorPeerVerifier(config: SupervisorVerifierConfig,
  deps: Readonly<{ fetcher?: typeof fetch; identity?: (audience: string) => Promise<string>;
    runSigner?: SignerRunner }> = {}) {
  const url = new URL(config.verifyUrl);
  const audience = new URL(config.audience);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      audience.protocol !== 'https:' || audience.username || audience.password ||
      config.audience !== url.origin ||
      !ID.test(config.targetComputer) ||
      (config.signerCommand !== undefined && !validateSignerCommand(config.signerCommand)) ||
      (config.signerCommand === undefined) !== (config.proofHeader === undefined) ||
      (config.proofHeader !== undefined && !validateProofHeader(config.proofHeader))) {
    throw new Error('Supervisor verifier unavailable.');
  }
  const proofHeader = config.proofHeader;
  const fetcher = deps.fetcher ?? fetch;
  const signerCommand = config.signerCommand;
  const runSigner = deps.runSigner ?? runSignerCommand;
  /** Runs the signer afresh for every verification: proofs are single-use and
   * short-lived, bound to these exact body bytes. Never log the proof or body. */
  const signedHeaders = async (argv: readonly string[], body: string) => {
    const bytes = Buffer.from(body, 'utf8');
    if (bytes.length > SIGNER_BODY_LIMIT) return null;
    const stdout = await runSigner(argv, JSON.stringify({ path: url.pathname,
      bodyBase64: bytes.toString('base64') }));
    const proof = parseSignerProof(stdout, { sourceComputer: config.targetComputer,
      audience: config.audience, path: url.pathname,
      bodySha256: createHash('sha256').update(bytes).digest('hex') });
    return proof && proofHeader ? { 'Content-Type': 'application/json',
      [proofHeader]: encodeSignerProof(proof) } : null;
  };
  /** Shared by both request paths: only an exact verified grant is accepted. */
  const acceptGrant = async (response: Response, threadId: string,
    capability: SupervisorPeerTarget['capability']): Promise<VerifiedSupervisorGrant | null> => {
    if (!response.ok || Number(response.headers.get('content-length') ?? 0) > 4_096) return null;
    const raw = await response.text();
    if (raw.length > 4_096) return null;
    const grant = JSON.parse(raw) as VerifiedSupervisorGrant;
    if (!grant || typeof grant.sourceComputer !== 'string' ||
        !Array.isArray(grant.capabilities)) return null;
    return authorizeSupervisorPeer(grant, { sourceComputer: grant.sourceComputer,
      targetComputer: config.targetComputer, threadId, capability }) === 'allowed' ? grant : null;
  };
  const readIdentity = deps.identity ?? (async (scope: string) => {
    const endpoint = new URL('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity');
    endpoint.searchParams.set('audience', scope);
    endpoint.searchParams.set('format', 'full');
    const result = await fetcher(endpoint, { headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS), redirect: 'error' });
    if (!result.ok || Number(result.headers.get('content-length') ?? 0) > 8_192) throw new Error('Identity unavailable.');
    const token = (await result.text()).trim();
    if (token.length > 8_192 || !TOKEN.test(token)) throw new Error('Identity unavailable.');
    return token;
  });
  // The machine identity is valid for about an hour. Reading it afresh for
  // every request made each verification depend on a slow local read; it is
  // kept until shortly before its own stated expiry and never beyond it.
  let held: { token: string; audience: string; refreshAtMs: number } | null = null;
  const identity = async (scope: string) => {
    const now = Date.now();
    if (held && held.audience === scope && now < held.refreshAtMs) return held.token;
    const token = await readIdentity(scope);
    const expiresAtMs = identityExpiryMs(token);
    held = expiresAtMs !== null && expiresAtMs - IDENTITY_REFRESH_MARGIN_MS > now
      ? { token, audience: scope, refreshAtMs: expiresAtMs - IDENTITY_REFRESH_MARGIN_MS } : null;
    return token;
  };
  return async (request: Request): Promise<VerifiedSupervisorGrant | null> => {
    const assertion = request.get(ASSERTION_HEADER);
    if (!assertion || assertion.length > 4_096 || !/^[A-Za-z0-9._-]+$/.test(assertion)) return null;
    const threadId = request.params.threadId;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId)) return null;
    const method = (request.method ?? 'GET').toUpperCase();
    const capability: SupervisorPeerTarget['capability'] | undefined =
      request.path.endsWith('/goal/create') ? 'goal:create' :
      request.path.endsWith('/goal/resume') ? 'goal:resume' :
      request.path.endsWith('/goal/status') ? 'goal:status-update' :
      request.path.endsWith('/goal/objective') ? 'goal:objective-update' :
      request.path.endsWith('/goal/document') ? 'goal:document-update' :
      request.path.endsWith('/goal') ? 'goal:read' :
      request.path.endsWith('/terminals/status') ? 'command:read' :
      request.path.endsWith('/turns/current') ? 'task:read' :
      request.path.includes('/submissions/') ? 'task:read' :
      request.path.includes('/artifacts/') ? 'artifact:read' :
      request.path.endsWith('/model') ? (
        method === 'POST' ? 'thread-model:update' :
        method === 'GET' ? 'thread-model:read' : undefined
      ) :
      request.path.endsWith('/terminals') ? 'command:read' : undefined;
    if (!capability) return null;
    if (signerCommand) {
      try {
        const body = JSON.stringify({ action: 'verify', assertion, targetComputer: config.targetComputer,
          threadId, capability });
        const headers = await signedHeaders(signerCommand, body);
        if (!headers) return null;
        // No Authorization header: the signed proof is the only machine evidence.
        const response = await fetcher(url, { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS), headers, body });
        return await acceptGrant(response, threadId, capability);
      } catch { return null; }
    }
    try {
      const token = await identity(config.audience);
      if (token.length > 8_192 || !TOKEN.test(token)) return null;
      const response = await fetcher(url, { method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'verify', assertion, targetComputer: config.targetComputer,
          threadId, capability }) });
      // A refused identity must not be presented again.
      if (response.status === 401) held = null;
      return await acceptGrant(response, threadId, capability);
    } catch { return null; }
  };
}
