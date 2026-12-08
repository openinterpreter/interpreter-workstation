import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { CONTRACT_METHODS, type ContractGroup, type ContractMethod } from "./contract-methods";

export type ContractStatus = "pass" | "fail" | "skip";

export type ContractResult = {
  group: ContractGroup;
  status: ContractStatus;
  reason?: string;
};

/**
 * Machine-readable outcome per method, written so two runtime builds can be
 * compared with a plain JSON diff. It records the runtime's version and
 * digest, never its path.
 */
export class ContractResults {
  private readonly results = new Map<ContractMethod, ContractResult>();
  runtimeVersion: string | null = null;

  record(method: ContractMethod, status: ContractStatus, reason?: string): void {
    const group = CONTRACT_METHODS.find((entry) => entry.method === method)?.group;
    if (!group) throw new Error(`${method} is not a contract method`);
    const previous = this.results.get(method);
    // A method checked in several places keeps its first failure.
    if (previous?.status === "fail") return;
    this.results.set(method, { group, status, ...(reason ? { reason: normalizeReason(reason) } : {}) });
  }

  toJson(runtimePath: string | null): Record<string, unknown> {
    const methods: Record<string, ContractResult> = {};
    for (const { method, group } of CONTRACT_METHODS) {
      methods[method] = this.results.get(method) ?? {
        group,
        status: "skip",
        reason: "not run in this invocation (filtered or setup failed)",
      };
    }
    const statuses = Object.values(methods).map((entry) => entry.status);
    return {
      schema: 1,
      runtime: {
        version: this.runtimeVersion,
        sha256: runtimePath ? sha256File(runtimePath) : null,
      },
      summary: {
        total: statuses.length,
        pass: statuses.filter((status) => status === "pass").length,
        fail: statuses.filter((status) => status === "fail").length,
        skip: statuses.filter((status) => status === "skip").length,
      },
      methods,
    };
  }

  write(path: string, runtimePath: string | null): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(this.toJson(runtimePath), null, 2)}\n`);
  }
}

/** Random ids and temporary paths would make two runs differ for no reason. */
function normalizeReason(reason: string): string {
  return reason
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>")
    .replace(/\/[^\s"']*interpreter-runtime-contract-[^\s"'/]+/g, "<tmp>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
}

function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}
