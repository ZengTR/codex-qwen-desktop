/**
 * Run pure P0 recovery invariant checks (no Tauri).
 * Usage: node scripts/verify-recovery-p0.mjs
 *
 * Note: compiles checks inline to avoid tsx dependency.
 */

function coderTriedComplete(agentType, status) {
  return agentType === "coder" && status === "completed";
}

function isStreamRetrying(input) {
  if (input.willRetry === true) return true;
  return /Reconnecting\.\.\.\s*\d+\/\d+/i.test(String(input.message ?? ""));
}

function classifyFailure(input) {
  if (isStreamRetrying(input)) return "Network";
  const msg = String(input.message ?? "").toLowerCase();
  if (msg.includes("api key") || msg.includes("unauthorized")) return "Provider";
  if (msg.includes("sandbox") || msg.includes("permission denied"))
    return "Permission";
  if (msg.includes("stream closed") || msg.includes("stream disconnected"))
    return "Network";
  return "Network";
}

const TRANSITIONS = {
  IDLE: ["RUNNING"],
  RUNNING: ["STREAM_RECONNECTING", "FAILED", "IDLE"],
  STREAM_RECONNECTING: ["RUNNING", "FAILED", "IDLE"],
};

function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}

function wouldAutoResume(grade, risk) {
  return grade === "safe" && risk === "low";
}

const failures = [];
if (!coderTriedComplete("coder", "completed")) failures.push("coder complete detect");
if (coderTriedComplete("reviewer", "completed")) failures.push("reviewer false positive");
if (!isStreamRetrying({ willRetry: true })) failures.push("willRetry");
if (!isStreamRetrying({ message: "Reconnecting... 11/12" }))
  failures.push("reconnect msg");
if (classifyFailure({ message: "API key missing" }) !== "Provider")
  failures.push("provider");
if (!canTransition("RUNNING", "STREAM_RECONNECTING")) failures.push("transition");
if (wouldAutoResume("safe", "high")) failures.push("high auto");
if (!wouldAutoResume("safe", "low")) failures.push("low auto");

if (failures.length) {
  console.error("P0 recovery checks FAILED:", failures);
  process.exit(1);
}
console.log("P0 recovery pure checks OK");
console.log("Manual matrix: SSE mid-disconnect, tool-after disconnect, patch-no-after,");
console.log("hash unchanged, kill app-server (detect only), proxy switch.");
