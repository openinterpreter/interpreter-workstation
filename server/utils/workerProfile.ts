import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const MAX_BYTES = 64 * 1024;
const invalid = () => new Error('Invalid worker profile');
type WorkerProfile = Readonly<{
  profileId: string; profileVersion: string; profileSha256: string; instructions: string;
}>;
let active: WorkerProfile | undefined;

/** Exactly four scalar fields. Count key tokens before accepting JSON.parse's
 * last-value-wins object, including escaped spellings of duplicate names. */
export function decodeWorkerProfile(bytes: Buffer): WorkerProfile {
  if (!bytes.length || bytes.length > MAX_BYTES) throw invalid();
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 4 ||
        data.schemaVersion !== 1) throw invalid();
    const { profileId, profileVersion, instructions } = data;
    if (typeof profileId !== 'string' || profileId.length > 64 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(profileId) ||
        typeof profileVersion !== 'string' || profileVersion.length > 64 ||
        !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(profileVersion) ||
        typeof instructions !== 'string' || !instructions.trim() || instructions.includes('\0') ||
        Buffer.from(instructions).toString() !== instructions) throw invalid();
    // The only non-key JSON strings are the three values above.
    if (text.match(/"(?:[^"\\]|\\.)*"/g)?.length !== 7) throw invalid();
    return Object.freeze({ profileId, profileVersion, instructions,
      profileSha256: createHash('sha256').update(bytes).digest('hex') });
  } catch {
    // Parser errors may contain the document or a local path.
    throw invalid();
  }
}

function readProfile(file: string): WorkerProfile {
  if (!isAbsolute(file)) throw invalid();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) throw invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, length);
      if (!read) break;
      length += read;
    }
    if (length !== stat.size) throw invalid();
    return decodeWorkerProfile(bytes.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

/** Startup only. No request, thread, task or model setting can select or
 * reload this contract. A fleet pin binds the actual bytes read here. */
export function installWorkerProfile(file?: string, expected = process.env.AGENT_HOST_WORKER_PROFILE_SHA256): void {
  if (!file && expected === undefined && !active) return;
  if (!file || active) throw invalid();
  try {
    const profile = readProfile(file);
    if (expected !== undefined && expected !== profile.profileSha256) throw invalid();
    active = profile;
  } catch {
    throw invalid();
  }
}

export function workerProfileMetadata() {
  if (!active) return {};
  const { profileId, profileVersion, profileSha256 } = active;
  return { profileId, profileVersion, profileSha256 };
}

export function workerInstructions(existing?: string | null) {
  if (!active) return existing ? { developerInstructions: existing } : {};
  const { profileId, profileVersion, profileSha256, instructions } = active;
  const contract = ['Worker profile ' + profileId + '@' + profileVersion + ' sha256:' + profileSha256,
    instructions].join('\n');
  return { developerInstructions: existing ? existing + '\n\n' + contract : contract };
}
