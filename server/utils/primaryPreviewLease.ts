import { randomBytes } from 'node:crypto';
import type { AppConfig } from '../configStore';
import { primaryKey, primaryProject } from '../primaryProjects';

// Local runtime identity only. Never serialize this into runner status, a
// renderer message, a URL or a cookie. The expected answer is not the value
// sent to the loopback port: another listener must not be able to echo it.
export function createPrimaryPreviewLease() {
  const controller = new AbortController();
  return Object.freeze({
    challenge: randomBytes(32).toString('hex'),
    proof: randomBytes(32).toString('hex'),
    signal: controller.signal,
    retire: () => controller.abort(),
  });
}

export type PrimaryPreviewLease = ReturnType<typeof createPrimaryPreviewLease>;

// A warm runner may outlive several selections. Returning to the same path
// must not restore a previous selection's credentials or open streams.
let selection: { key: string; runner: PrimaryPreviewLease; lease: PrimaryPreviewLease } | undefined;

function selectionKey(config: AppConfig) {
  return JSON.stringify([primaryKey(config), primaryProject(config), config.simpleProjectPath]);
}

export function observePrimarySelection(config: AppConfig | null) {
  if (selection && (!config || selection.key !== selectionKey(config))) {
    const old = selection;
    selection = undefined;
    old.lease.retire();
  }
}

export function selectedPreviewLease(runner: PrimaryPreviewLease, config: AppConfig, path: string) {
  observePrimarySelection(config);
  if (runner.signal.aborted || primaryProject(config) !== path) return null;
  if (selection?.runner === runner && !selection.lease.signal.aborted) return selection.lease;
  observePrimarySelection(null);
  const controller = new AbortController();
  const retire = () => controller.abort();
  const lease = Object.freeze({ ...runner, signal: controller.signal, retire });
  runner.signal.addEventListener('abort', retire, { once: true });
  controller.signal.addEventListener('abort', () => {
    runner.signal.removeEventListener('abort', retire);
    if (selection?.lease === lease) selection = undefined;
  }, { once: true });
  selection = { key: selectionKey(config), runner, lease };
  return lease;
}
