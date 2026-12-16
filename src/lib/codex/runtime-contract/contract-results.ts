import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { CONTRACT_GROUPS, CONTRACT_METHODS, type ContractGroup, type ContractMethod } from "./contract-methods";

export type ContractStatus = "pass" | "fail" | "skip";

export type ContractResult = {
  group: ContractGroup;
  status: ContractStatus;
  reason?: string;
  /** False when the run ended before this check reported anything. */
  recorded: boolean;
};

/** Reason for a method whose group was not requested in this invocation. The
 * comparison only excuses a lost pass when the request and this record agree. */
export const NOT_REQUESTED_REASON = "not run: group not requested";
/** Reason for a requested method that never reported (crash, hook failure or
 * timeout). It counts as a failure. */
export const NOT_RECORDED_REASON = "not recorded: the run ended before this check reported";

/**
 * Machine-readable outcome per method, written so two runtime builds can be
 * compared with scripts/compare-runtime-contract.mjs. It records the runtime's
 * version and digest, never its path. The file is rewritten after every
 * check, so an interrupted run still leaves an accurate record.
 */
export class ContractResults {
  private readonly results = new Map<ContractMethod, ContractResult>();
  private readonly setupFailures: Partial<Record<ContractGroup, string>> = {};
  private readonly completedGroups = new Set<ContractGroup>();
  runtimeVersion: string | null = null;
  private runtimeSha256: string | null | undefined;

  constructor(
    private readonly options: {
      path: string | null;
      runtimePath: string | null;
      /** null means every group was requested. */
      requestedGroups: ContractGroup[] | null;
      networkIsolated: boolean | null;
    },
  ) {}

  isRequested(group: ContractGroup): boolean {
    return this.options.requestedGroups === null || this.options.requestedGroups.includes(group);
  }

  record(method: ContractMethod, status: ContractStatus, reason?: string): void {
    const group = groupOf(method);
    const previous = this.results.get(method);
    // A method checked in several places keeps its first failure.
    if (previous?.status === "fail") return;
    this.results.set(method, {
      group,
      status,
      ...(reason ? { reason: normalizeReason(reason) } : {}),
      recorded: true,
    });
    this.flush();
  }

  recordSetupFailure(group: ContractGroup, reason: string): void {
    this.setupFailures[group] = normalizeReason(reason);
    this.flush();
  }

  recordGroupCompleted(group: ContractGroup): void {
    this.completedGroups.add(group);
    this.flush();
  }

  toJson(): Record<string, unknown> {
    const methods: Record<string, ContractResult> = {};
    for (const { method, group } of CONTRACT_METHODS) {
      methods[method] = this.results.get(method) ?? (this.isRequested(group)
        ? { group, status: "fail", reason: NOT_RECORDED_REASON, recorded: false }
        : { group, status: "skip", reason: NOT_REQUESTED_REASON, recorded: false });
    }
    const statuses = Object.values(methods).map((entry) => entry.status);
    const allGroups = Object.keys(CONTRACT_GROUPS) as ContractGroup[];
    return {
      schema: 2,
      runtime: {
        version: this.runtimeVersion,
        sha256: this.digest(),
      },
      networkIsolated: this.options.networkIsolated,
      requestedGroups: this.options.requestedGroups ?? allGroups,
      completedGroups: allGroups.filter((group) => this.completedGroups.has(group)),
      setupFailures: this.setupFailures,
      timedOut: false,
      summary: {
        total: statuses.length,
        pass: statuses.filter((status) => status === "pass").length,
        fail: statuses.filter((status) => status === "fail").length,
        skip: statuses.filter((status) => status === "skip").length,
      },
      methods,
    };
  }

  /** Hashed once: the file is rewritten after every check. */
  private digest(): string | null {
    if (this.runtimeSha256 === undefined) {
      this.runtimeSha256 = this.options.runtimePath ? sha256File(this.options.runtimePath) : null;
    }
    return this.runtimeSha256;
  }

  flush(): void {
    const path = this.options.path;
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.partial`;
    writeFileSync(temporary, `${JSON.stringify(this.toJson(), null, 2)}\n`);
    renameSync(temporary, path);
  }
}

export function groupOf(method: ContractMethod): ContractGroup {
  const group = CONTRACT_METHODS.find((entry) => entry.method === method)?.group;
  if (!group) throw new Error(`${method} is not a contract method`);
  return group;
}

/** Random ids, ports and temporary paths would make two runs differ. */
function normalizeReason(reason: string): string {
  return reason
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>")
    .replace(/\/[^\s"']*interpreter-runtime-contract-[^\s"'/]+/g, "<tmp>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
    .slice(0, 700);
}

function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}
