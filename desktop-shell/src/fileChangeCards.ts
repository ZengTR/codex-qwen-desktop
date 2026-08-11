/**
 * Cursor-like file-change cards: parse app-server fileChange / turn diffs
 * into per-file path + added/removed line stats.
 */

export type FileChangeCardStatus =
  | "writing"
  | "done"
  | "failed"
  | "declined";

export type FileDiffCard = {
  id: string;
  /** Absolute or workspace-relative path from the protocol. */
  path: string;
  added: number;
  removed: number;
  status: FileChangeCardStatus;
  /** Optional kind hint from PatchChangeKind. */
  kind?: "add" | "delete" | "update";
};

type FileUpdateChangeLike = {
  path?: unknown;
  kind?: unknown;
  diff?: unknown;
  file?: unknown;
};

function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Strip git a/b prefixes and quotes from a ---/+++ path token. */
export function normalizeDiffPath(raw: string): string {
  let p = raw.trim();
  if (
    (p.startsWith('"') && p.endsWith('"')) ||
    (p.startsWith("'") && p.endsWith("'"))
  ) {
    p = p.slice(1, -1);
  }
  if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2);
  return p;
}

/** Line count for plain Add/Delete content (matches TUI `content.lines().count()`). */
function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  if (parts.length > 0 && parts[parts.length - 1] === "" && content.endsWith("\n")) {
    return parts.length - 1;
  }
  return parts.length;
}

/** Count + / − lines in a unified diff body (headers ignored). */
export function countUnifiedDiffStats(diff: string): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const raw of diff.split(/\r?\n/)) {
    if (
      raw.startsWith("+++") ||
      raw.startsWith("---") ||
      raw.startsWith("@@") ||
      raw.startsWith("diff ") ||
      raw.startsWith("index ") ||
      raw.startsWith("new file") ||
      raw.startsWith("deleted file") ||
      raw.startsWith("old mode") ||
      raw.startsWith("new mode") ||
      raw.startsWith("similarity ") ||
      raw.startsWith("rename ") ||
      raw.startsWith("copy ") ||
      raw.startsWith("Binary ") ||
      raw.startsWith("\\")
    ) {
      continue;
    }
    if (raw.startsWith("+")) added += 1;
    else if (raw.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

function kindType(kind: unknown): "add" | "delete" | "update" | undefined {
  if (kind == null) return undefined;
  if (typeof kind === "string") {
    const k = kind.toLowerCase();
    if (k === "add" || k === "delete" || k === "update") return k;
    return undefined;
  }
  if (typeof kind === "object" && kind !== null && "type" in kind) {
    return kindType((kind as { type: unknown }).type);
  }
  return undefined;
}

/**
 * Stats for one FileUpdateChange.
 * Add/Delete carry plain file content in `diff`; Update carries a unified diff.
 */
export function countFileUpdateChange(change: FileUpdateChangeLike): {
  added: number;
  removed: number;
  kind?: "add" | "delete" | "update";
} {
  const kind = kindType(change.kind);
  const diff = typeof change.diff === "string" ? change.diff : "";
  if (kind === "add") {
    return { added: countContentLines(diff), removed: 0, kind };
  }
  if (kind === "delete") {
    return { added: 0, removed: countContentLines(diff), kind };
  }
  // update or unknown: treat as unified diff; if no +/- found and looks like plain text, count as additions
  const stats = countUnifiedDiffStats(diff);
  if (stats.added === 0 && stats.removed === 0 && diff.trim() && !diff.includes("@@")) {
    return { added: countContentLines(diff), removed: 0, kind: kind ?? "update" };
  }
  return { ...stats, kind: kind ?? "update" };
}

/** Split a turn-level aggregated unified diff into per-file stats. */
export function parseTurnUnifiedDiff(unified: string): Array<{
  path: string;
  added: number;
  removed: number;
}> {
  const files: Array<{ path: string; added: number; removed: number }> = [];
  let pendingMinus: string | null = null;
  let current: { path: string; added: number; removed: number } | null = null;

  const flush = () => {
    if (current) files.push(current);
    current = null;
  };

  for (const raw of unified.split(/\r?\n/)) {
    if (raw.startsWith("--- ")) {
      flush();
      const p = normalizeDiffPath(raw.slice(4));
      pendingMinus = p === "/dev/null" ? null : p;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const p = normalizeDiffPath(raw.slice(4));
      const path = p === "/dev/null" ? pendingMinus : p;
      pendingMinus = null;
      if (path) current = { path, added: 0, removed: 0 };
      continue;
    }
    if (!current) continue;
    if (
      raw.startsWith("@@") ||
      raw.startsWith("diff ") ||
      raw.startsWith("index ") ||
      raw.startsWith("new file") ||
      raw.startsWith("deleted file") ||
      raw.startsWith("old mode") ||
      raw.startsWith("new mode") ||
      raw.startsWith("similarity ") ||
      raw.startsWith("rename ") ||
      raw.startsWith("copy ") ||
      raw.startsWith("Binary ") ||
      raw.startsWith("\\")
    ) {
      continue;
    }
    if (raw.startsWith("+")) current.added += 1;
    else if (raw.startsWith("-")) current.removed += 1;
  }
  flush();

  // Merge duplicate path entries (same file touched in multiple hunks/sections).
  const byPath = new Map<string, { path: string; added: number; removed: number }>();
  for (const f of files) {
    const prev = byPath.get(f.path);
    if (prev) {
      prev.added += f.added;
      prev.removed += f.removed;
    } else {
      byPath.set(f.path, { ...f });
    }
  }
  return Array.from(byPath.values());
}

export function mapPatchStatus(status: unknown): FileChangeCardStatus {
  const s = String(status ?? "").toLowerCase();
  if (s === "completed" || s === "done") return "done";
  if (s === "failed") return "failed";
  if (s === "declined") return "declined";
  return "writing";
}

export function statusLabelZh(status: FileChangeCardStatus): string {
  switch (status) {
    case "writing":
      return "写入中";
    case "done":
      return "已完成";
    case "failed":
      return "失败";
    case "declined":
      return "已拒绝";
    default:
      return status;
  }
}

export function basename(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(i + 1) : path;
}

/** Prefer a path relative to cwd when possible. */
export function displayRelativePath(path: string, cwd: string): string {
  if (!cwd || !path) return path;
  const normPath = path.replace(/\\/g, "/");
  const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const lowerPath = normPath.toLowerCase();
  const lowerCwd = normCwd.toLowerCase();
  if (lowerPath === lowerCwd) return ".";
  if (lowerPath.startsWith(`${lowerCwd}/`)) {
    return normPath.slice(normCwd.length + 1);
  }
  return path;
}

export function resolveOpenPath(path: string, cwd: string): string {
  if (!path || path === "(turn diff)") return path;
  if (
    /^[a-zA-Z]:[\\/]/.test(path) ||
    path.startsWith("/") ||
    path.startsWith("\\\\")
  ) {
    return path;
  }
  if (!cwd.trim()) return path;
  const sep = cwd.includes("\\") ? "\\" : "/";
  return `${cwd.replace(/[\\/]+$/, "")}${sep}${path.replace(/^[\\/]+/, "")}`;
}

export function cardsFromFileChangeItem(
  item: {
    id?: unknown;
    changes?: unknown;
    status?: unknown;
    path?: unknown;
  },
  statusOverride?: FileChangeCardStatus,
): FileDiffCard[] {
  const status = statusOverride ?? mapPatchStatus(item.status);
  const itemId = String(item.id ?? uid("diff"));
  const changes = Array.isArray(item.changes) ? item.changes : [];

  if (changes.length === 0) {
    const path = String(item.path ?? "file");
    return [
      {
        id: `${itemId}:${path}`,
        path,
        added: 0,
        removed: 0,
        status,
      },
    ];
  }

  return changes.map((raw, index) => {
    const change = (raw ?? {}) as FileUpdateChangeLike;
    const path = String(change.path ?? change.file ?? "file");
    const { added, removed, kind } = countFileUpdateChange(change);
    return {
      id: `${itemId}:${path}:${index}`,
      path,
      added,
      removed,
      status,
      kind,
    };
  });
}

export function cardsFromTurnUnifiedDiff(
  unified: string,
  status: FileChangeCardStatus = "done",
): FileDiffCard[] {
  return parseTurnUnifiedDiff(unified).map((f) => ({
    id: uid("diff"),
    path: f.path,
    added: f.added,
    removed: f.removed,
    status,
  }));
}

/**
 * Upsert by normalized path. Later entries win for stats/status;
 * preserves earlier id when path matches.
 */
export function upsertDiffCards(
  existing: FileDiffCard[],
  incoming: FileDiffCard[],
): FileDiffCard[] {
  const map = new Map<string, FileDiffCard>();
  for (const card of existing) {
    map.set(card.path.replace(/\\/g, "/"), card);
  }
  for (const card of incoming) {
    const key = card.path.replace(/\\/g, "/");
    const prev = map.get(key);
    if (prev) {
      map.set(key, {
        ...prev,
        ...card,
        id: prev.id,
        path: card.path || prev.path,
      });
    } else {
      map.set(key, card);
    }
  }
  return Array.from(map.values());
}

/**
 * Merge turn-level aggregated diff stats into existing cards.
 * Keeps in-progress cards for paths not yet present in the turn diff.
 */
export function mergeTurnDiffCards(
  existing: FileDiffCard[],
  unified: string,
): FileDiffCard[] {
  const parsed = cardsFromTurnUnifiedDiff(unified, "done");
  if (parsed.length === 0 && unified.trim()) {
    return upsertDiffCards(existing, [
      {
        id: uid("diff"),
        path: "(turn diff)",
        added: 0,
        removed: 0,
        status: "done",
      },
    ]);
  }
  const prevByPath = new Map(
    existing.map((c) => [c.path.replace(/\\/g, "/"), c]),
  );
  const incoming: FileDiffCard[] = parsed.map((card) => {
    const prev = prevByPath.get(card.path.replace(/\\/g, "/"));
    if (!prev) return card;
    const status: FileChangeCardStatus =
      prev.status === "failed" || prev.status === "declined"
        ? prev.status
        : "done";
    return {
      ...card,
      id: prev.id,
      // Turn diff means the edit was applied for this path.
      status,
      kind: prev.kind ?? card.kind,
    };
  });
  return upsertDiffCards(existing, incoming);
}
