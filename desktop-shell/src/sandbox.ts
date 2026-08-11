/**
 * Desktop coding default: allow apply_patch / writes under the workspace.
 * Wire value for thread/start `sandbox` (SandboxMode).
 */
export const DEFAULT_THREAD_SANDBOX = "workspace-write" as const;

/** Wire shape for thread/settings/update / turn/start `sandboxPolicy`. */
export const WORKSPACE_WRITE_SANDBOX_POLICY = {
  type: "workspaceWrite" as const,
  writableRoots: [] as string[],
  networkAccess: false,
  excludeTmpdirEnvVar: false,
  excludeSlashTmp: false,
};

export type SandboxKind =
  | "workspace-write"
  | "read-only"
  | "danger-full-access"
  | "external"
  | "unknown";

export function sandboxKindOf(sandbox: unknown): SandboxKind {
  if (!sandbox || typeof sandbox !== "object") return "unknown";
  const type = String((sandbox as { type?: unknown }).type ?? "");
  switch (type) {
    case "workspaceWrite":
      return "workspace-write";
    case "readOnly":
      return "read-only";
    case "dangerFullAccess":
      return "danger-full-access";
    case "externalSandbox":
      return "external";
    default:
      return "unknown";
  }
}

export function sandboxLabelZh(sandbox: unknown): string {
  switch (sandboxKindOf(sandbox)) {
    case "workspace-write":
      return "可写（workspace-write）";
    case "read-only":
      return "只读（read-only）";
    case "danger-full-access":
      return "无沙盒（full-access）";
    case "external":
      return "外部沙盒";
    case "unknown":
      return "沙盒未知";
  }
}

export function isReadOnlySandbox(sandbox: unknown): boolean {
  return sandboxKindOf(sandbox) === "read-only";
}
