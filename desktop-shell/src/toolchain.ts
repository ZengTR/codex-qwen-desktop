/**
 * Phase 5 — toolchain orchestration helpers (prompts, verify heuristics, danger patterns).
 * No second sandbox: reuse Codex shell + approvalPolicy on-request.
 */

export type WorkspaceKind =
  | "node"
  | "rust"
  | "python"
  | "go"
  | "java_maven"
  | "java_gradle"
  | "unknown";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** Result of probing the workspace root for known project markers. */
export type WorkspaceProbe = {
  cwd: string;
  kinds: WorkspaceKind[];
  packageManager?: PackageManager;
  markers: string[];
};

export type VerifyCategory = "build" | "test" | "lint" | "git" | "deps";

export type VerifySuggestion = {
  id: string;
  label: string;
  command: string;
  category: VerifyCategory;
};

export type DangerousSeverity = "high" | "medium";

export type DangerousMatch = {
  id: string;
  reason: string;
  severity: DangerousSeverity;
};

/** Force path + incremental-diff style reporting in agent turns. */
export const DIFF_OUTPUT_GUIDANCE = [
  "Output format for file changes (required when you edit files):",
  "- Name every changed path relative to the workspace root.",
  "- Prefer apply_patch / incremental edits; never rewrite whole files unless necessary.",
  "- In your final message, list each path with a short incremental summary",
  "  (what changed and why), not a full file dump.",
  "- If verification failed, quote the failing command and the key error lines.",
].join("\n");

/** Developer-tool usage guidance injected into plan / step / review prompts. */
export const TOOLCHAIN_GUIDANCE = [
  "Toolchain (use existing Codex tools — do not invent a parallel runtime):",
  "- File ops: incremental patches; mention paths + diffs; suggest git checkout -- <paths> for rollback (never force).",
  "- Version control: use git status/diff/log to verify; never force-push, never silent checkout of unrelated branches,",
  "  never git reset --hard / clean -fdx unless the user explicitly asked.",
  "- Build / test / lint: after meaningful code changes, run the project’s normal commands",
  "  (npm/pnpm/yarn, cargo, mvn, go test, eslint/pylint/go vet, etc.) via shell when appropriate.",
  "- Capture compile/test/lint errors into your summary so the next step can fix them.",
  "- Dependencies: if installing packages, note version conflicts; prefer lockfile-aware installs.",
  "- Prefer the step’s verification field; if empty, pick the lightest relevant check.",
].join("\n");

/** Blocklist hints for the model (UX still enforces approval on-request). */
export const SECURITY_GUIDANCE = [
  "Security / shell safety:",
  "- Avoid destructive or opaque commands unless the user explicitly requested them:",
  "  rm -rf, del /s, format, mkfs, dd if=, curl|sh / wget|sh, Invoke-Expression downloads,",
  "  chmod of secrets, chmod 777 on broad trees, kill -9 on system PIDs,",
  "  git push --force, git reset --hard, git clean -fdx.",
  "- Prefer scoped, reversible commands. Expect human approval for risky shell.",
].join("\n");

const DANGEROUS_PATTERNS: Array<{
  id: string;
  severity: DangerousSeverity;
  reason: string;
  re: RegExp;
}> = [
  {
    id: "rm-rf",
    severity: "high",
    reason: "Recursive delete (rm -rf / Remove-Item -Recurse -Force)",
    re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b|Remove-Item\b.*(-Recurse|-r).*-Force|\bdel\s+\/s\b/i,
  },
  {
    id: "curl-pipe-sh",
    severity: "high",
    reason: "Remote script piped to shell (curl|sh / wget|sh)",
    re: /\b(curl|wget)\b[^|\n]*\|\s*(ba)?sh\b|\bInvoke-Expression\b.*\b(DownloadString|DownloadFile|irm|iwr)\b/i,
  },
  {
    id: "force-push",
    severity: "high",
    reason: "git push --force (destructive to remote history)",
    re: /\bgit\s+push\b[^\n]*--force\b|\bgit\s+push\b[^\n]*-f\b/i,
  },
  {
    id: "hard-reset",
    severity: "high",
    reason: "git reset --hard or git clean -fdx",
    re: /\bgit\s+reset\s+--hard\b|\bgit\s+clean\b[^\n]*-[a-zA-Z]*f[a-zA-Z]*d/i,
  },
  {
    id: "disk-wipe",
    severity: "high",
    reason: "Disk / filesystem wipe (format, mkfs, dd)",
    re: /\b(format|mkfs(\.\w+)?)\b|\bdd\s+if=/i,
  },
  {
    id: "chmod-777",
    severity: "medium",
    reason: "Overly permissive chmod 777",
    re: /\bchmod\s+(-R\s+)?777\b/i,
  },
  {
    id: "sudo-broad",
    severity: "medium",
    reason: "Elevated / broad privilege command",
    re: /\bsudo\b|\bStart-Process\b.*-Verb\s+RunAs/i,
  },
  {
    id: "kill-9",
    severity: "medium",
    reason: "Forced process kill",
    re: /\bkill\s+-9\b|\bStop-Process\b.*-Force/i,
  },
];

export function matchDangerousCommand(command: string): DangerousMatch[] {
  const cmd = command.trim();
  if (!cmd) return [];
  const hits: DangerousMatch[] = [];
  for (const p of DANGEROUS_PATTERNS) {
    if (p.re.test(cmd)) {
      hits.push({ id: p.id, reason: p.reason, severity: p.severity });
    }
  }
  return hits;
}

export function isHighDanger(matches: DangerousMatch[]): boolean {
  return matches.some((m) => m.severity === "high");
}

/** Infer kinds from filenames when a live probe is unavailable. */
export function inferKindsFromPaths(paths: string[]): WorkspaceKind[] {
  const kinds = new Set<WorkspaceKind>();
  for (const raw of paths) {
    const p = raw.replace(/\\/g, "/").toLowerCase();
    if (
      p.endsWith("package.json") ||
      p.endsWith(".ts") ||
      p.endsWith(".tsx") ||
      p.endsWith(".js") ||
      p.endsWith(".jsx")
    ) {
      kinds.add("node");
    }
    if (p.endsWith("cargo.toml") || p.endsWith(".rs")) kinds.add("rust");
    if (
      p.endsWith("pyproject.toml") ||
      p.endsWith("requirements.txt") ||
      p.endsWith(".py")
    ) {
      kinds.add("python");
    }
    if (p.endsWith("go.mod") || p.endsWith(".go")) kinds.add("go");
    if (p.endsWith("pom.xml")) kinds.add("java_maven");
    if (p.endsWith("build.gradle") || p.endsWith("build.gradle.kts")) {
      kinds.add("java_gradle");
    }
  }
  return kinds.size ? Array.from(kinds) : ["unknown"];
}

export function emptyProbe(cwd = ""): WorkspaceProbe {
  return { cwd, kinds: ["unknown"], markers: [] };
}

/** Merge probe + path hints (paths can add kinds the root probe missed). */
export function mergeProbeWithPaths(
  probe: WorkspaceProbe | null | undefined,
  paths: string[],
): WorkspaceProbe {
  const base = probe ?? emptyProbe();
  const fromPaths = inferKindsFromPaths(paths);
  const kinds = Array.from(
    new Set([
      ...base.kinds.filter((k) => k !== "unknown"),
      ...fromPaths.filter((k) => k !== "unknown"),
    ]),
  );
  return {
    ...base,
    kinds: kinds.length ? kinds : ["unknown"],
  };
}

function nodeRunner(pm?: PackageManager): string {
  switch (pm) {
    case "pnpm":
      return "pnpm";
    case "yarn":
      return "yarn";
    case "bun":
      return "bun";
    default:
      return "npm";
  }
}

function nodeScript(pm: PackageManager | undefined, script: string): string {
  const r = nodeRunner(pm);
  if (r === "npm") return `npm run ${script}`;
  if (r === "yarn") return `yarn ${script}`;
  if (r === "bun") return `bun run ${script}`;
  return `pnpm ${script}`;
}

/**
 * Compact verify suggestions for the UI panel.
 * Prefer light, copyable commands; agent still runs them via Codex shell.
 */
export function buildVerifySuggestions(
  probe: WorkspaceProbe,
  opts?: {
    filesChanged?: string[];
    stepVerification?: string;
    includeGit?: boolean;
  },
): VerifySuggestion[] {
  const files = opts?.filesChanged ?? [];
  const merged = mergeProbeWithPaths(probe, files);
  const out: VerifySuggestion[] = [];
  const push = (
    id: string,
    label: string,
    command: string,
    category: VerifyCategory,
  ) => {
    if (out.some((s) => s.command === command)) return;
    out.push({ id, label, command, category });
  };

  const stepVerify = opts?.stepVerification?.trim();
  if (stepVerify && looksLikeShellCommand(stepVerify)) {
    push("step-verify", "步骤验证", stepVerify, "test");
  }

  if (opts?.includeGit !== false) {
    push("git-status", "Git 状态", "git status --short", "git");
    push("git-diff", "Git 差异", "git diff --stat", "git");
  }

  for (const kind of merged.kinds) {
    switch (kind) {
      case "node": {
        const pm = merged.packageManager;
        push("node-build", "构建", nodeScript(pm, "build"), "build");
        push("node-test", "测试", nodeScript(pm, "test"), "test");
        push("node-lint", "代码检查", nodeScript(pm, "lint"), "lint");
        if (merged.markers.includes("tsconfig.json")) {
          push("node-tsc", "类型检查", "npx tsc --noEmit", "build");
        }
        break;
      }
      case "rust":
        push("cargo-check", "Cargo 检查", "cargo check", "build");
        push("cargo-test", "Cargo 测试", "cargo test", "test");
        push("cargo-clippy", "Clippy", "cargo clippy -- -D warnings", "lint");
        break;
      case "python":
        push("py-compile", "编译检查", "python -m compileall .", "build");
        push("py-pytest", "Pytest", "pytest -q", "test");
        push("py-ruff", "Ruff 检查", "ruff check .", "lint");
        break;
      case "go":
        push("go-build", "Go 构建", "go build ./...", "build");
        push("go-test", "Go 测试", "go test ./...", "test");
        push("go-vet", "Go vet", "go vet ./...", "lint");
        break;
      case "java_maven":
        push("mvn-compile", "Maven 编译", "mvn -q -DskipTests compile", "build");
        push("mvn-test", "Maven 测试", "mvn -q test", "test");
        break;
      case "java_gradle":
        push("gradle-build", "Gradle 构建", "./gradlew compileJava", "build");
        push("gradle-test", "Gradle 测试", "./gradlew test", "test");
        break;
      default:
        break;
    }
  }

  if (merged.kinds.includes("node")) {
    push(
      "node-install",
      "安装依赖",
      `${nodeRunner(merged.packageManager)} install`,
      "deps",
    );
  }

  return out.slice(0, 8);
}

function looksLikeShellCommand(text: string): boolean {
  if (text.length > 200 || text.includes("\n")) return false;
  return /^(npm|pnpm|yarn|bun|cargo|go|mvn|gradle|pytest|python|ruff|eslint|npx|just|make|git)\b/i.test(
    text,
  );
}

/** Prompt block shared by plan / step / review builders. */
export function toolchainPromptBlock(): string {
  return [DIFF_OUTPUT_GUIDANCE, "", TOOLCHAIN_GUIDANCE, "", SECURITY_GUIDANCE].join(
    "\n",
  );
}

export function buildVerifyTurnPrompt(args: {
  userRequest: string;
  planSummary: string;
  stepTitle: string;
  commands: string[];
  filesChanged: string[];
  priorError?: string;
}): string {
  const cmds =
    args.commands.length > 0
      ? args.commands.map((c, i) => `${i + 1}. ${c}`).join("\n")
      : "(no specific commands — pick the lightest build/test/lint for this workspace)";
  return [
    "Run a short verification pass for the current plan step.",
    "Use shell tools only as needed. Do NOT start new features or unrelated edits.",
    "If a check fails, stop and report the failing command + key error lines.",
    "If checks pass, say so briefly and list what you ran.",
    "",
    toolchainPromptBlock(),
    "",
    "User request:",
    args.userRequest.trim(),
    "",
    "Plan summary:",
    args.planSummary,
    "",
    `Step: ${args.stepTitle}`,
    args.filesChanged.length
      ? `Files changed: ${args.filesChanged.join(", ")}`
      : "Files changed: (none recorded)",
    args.priorError ? `Prior error context:\n${args.priorError}` : "",
    "",
    "Suggested commands (run the relevant ones; skip ones that clearly do not apply):",
    cmds,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Format verify turn output for Fix / next-step context. */
export function formatVerifyFeedbackForPrompt(
  commands: string[],
  assistantExcerpt: string,
  turnError?: string,
): string {
  const lines = ["### Verification turn feedback"];
  if (commands.length) {
    lines.push(`Requested commands: ${commands.join(" ; ")}`);
  }
  if (turnError) lines.push(`Turn error: ${turnError}`);
  if (assistantExcerpt.trim()) {
    lines.push("Agent report:", assistantExcerpt.trim());
  }
  return lines.join("\n");
}

/**
 * Parse Tauri probe_workspace payload (tolerant of partial fields).
 */
export function normalizeWorkspaceProbe(
  raw: unknown,
  cwd: string,
): WorkspaceProbe {
  if (!raw || typeof raw !== "object") return emptyProbe(cwd);
  const obj = raw as Record<string, unknown>;
  const markers = Array.isArray(obj.markers)
    ? obj.markers.filter((m): m is string => typeof m === "string")
    : [];
  const kindsRaw = Array.isArray(obj.kinds) ? obj.kinds : [];
  const allowed: WorkspaceKind[] = [
    "node",
    "rust",
    "python",
    "go",
    "java_maven",
    "java_gradle",
    "unknown",
  ];
  const kinds = kindsRaw
    .filter((k): k is WorkspaceKind =>
      typeof k === "string" ? (allowed as string[]).includes(k) : false,
    )
    .filter((k) => k !== "unknown");
  let packageManager: PackageManager | undefined;
  const pm = obj.packageManager;
  if (
    pm === "npm" ||
    pm === "pnpm" ||
    pm === "yarn" ||
    pm === "bun"
  ) {
    packageManager = pm;
  }
  return {
    cwd: typeof obj.cwd === "string" ? obj.cwd : cwd,
    kinds: kinds.length ? kinds : markers.length ? ["unknown"] : ["unknown"],
    packageManager,
    markers,
  };
}
