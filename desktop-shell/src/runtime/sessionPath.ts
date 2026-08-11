/**
 * Safe session directory key: hash(threadId), never raw path segments.
 */

export async function hashThreadId(threadId: string): Promise<string> {
  const data = new TextEncoder().encode(threadId);
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 32);
  }
  // Fallback (non-crypto) — still sanitize
  let h = 0;
  for (let i = 0; i < threadId.length; i++) {
    h = (h * 31 + threadId.charCodeAt(i)) >>> 0;
  }
  return `t${h.toString(16).padStart(8, "0")}${threadId.length}`;
}

export function sanitizeThreadIdForMeta(threadId: string): string {
  return threadId.replace(/[^\w.-]+/g, "_").slice(0, 200);
}
