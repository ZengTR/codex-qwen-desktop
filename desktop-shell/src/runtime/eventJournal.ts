import { invoke } from "@tauri-apps/api/core";
import { hashThreadId, sanitizeThreadIdForMeta } from "./sessionPath";
import type { JournalEvent, SessionMeta } from "./types";

const seenKeys = new Set<string>();

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `evt_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function dedupeKey(ev: Pick<JournalEvent, "source" | "seq" | "instanceId" | "id">): string {
  if (ev.seq != null) return `${ev.source}:${ev.instanceId}:${ev.seq}`;
  return `id:${ev.id}`;
}

export async function ensureSession(
  threadId: string,
  cwd?: string | null,
): Promise<string> {
  const sessionKey = await hashThreadId(threadId);
  const meta: SessionMeta = {
    originalThreadId: sanitizeThreadIdForMeta(threadId),
    createdAt: new Date().toISOString(),
    cwd: cwd ?? null,
  };
  await invoke("runtime_ensure_session", { sessionKey, meta });
  return sessionKey;
}

export async function appendJournalEvent(
  threadId: string,
  partial: Omit<JournalEvent, "id" | "timestamp" | "threadId"> & {
    id?: string;
    timestamp?: string;
  },
): Promise<JournalEvent | null> {
  const event: JournalEvent = {
    id: partial.id ?? newId(),
    source: partial.source,
    seq: partial.seq,
    agentType: partial.agentType,
    instanceId: partial.instanceId,
    threadId,
    timestamp: partial.timestamp ?? new Date().toISOString(),
    type: partial.type,
    payload: partial.payload,
  };
  const key = dedupeKey(event);
  if (seenKeys.has(key)) return null;
  seenKeys.add(key);
  if (seenKeys.size > 5000) {
    const drop = [...seenKeys].slice(0, 1000);
    for (const k of drop) seenKeys.delete(k);
  }
  const sessionKey = await hashThreadId(threadId);
  await invoke("runtime_journal_append", { sessionKey, event });
  return event;
}

export async function readJournalTail(
  threadId: string,
  maxLines = 200,
): Promise<JournalEvent[]> {
  const sessionKey = await hashThreadId(threadId);
  return invoke("runtime_journal_tail", { sessionKey, maxLines });
}
