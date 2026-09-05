import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./App.css";
import {
  PLANNER_MODEL_ID,
  PlanStatus,
  ExecutionPlan,
  StepResult,
  StepReview,
  buildRollbackSuggestion,
  buildStepExecutionPrompt,
  buildStepReviewPrompt,
  buildStepResult,
  buildPlanningPrompt,
  parseExecutionPlan,
  parseStepReview,
  planToEditableText,
  reviewGateDecision,
  stripThinkTags,
  tryParseEditedPlan,
  truncateText,
  withStepReview,
} from "./planning";
import {
  WorkspaceProbe,
  VerifySuggestion,
  buildVerifySuggestions,
  buildVerifyTurnPrompt,
  emptyProbe,
  formatVerifyFeedbackForPrompt,
  isHighDanger,
  matchDangerousCommand,
  normalizeWorkspaceProbe,
} from "./toolchain";
import {
  DEFAULT_PROVIDER,
  MODEL_IDS,
  AUTO_MODEL_ID,
  ProviderKeyStatus,
  emptyKeyStatus,
  presetForModel,
} from "./providers";
import {
  isAutoModel,
  resolveWireModel,
  type AutoPick,
} from "./autoModel";
import { ModelListPicker } from "./ModelListPicker";
import {
  type FileDiffCard,
  basename as fileBasename,
  cardsFromFileChangeItem,
  displayRelativePath,
  mergeTurnDiffCards,
  parseTurnUnifiedDiff,
  resolveOpenPath,
  statusLabelZh,
  upsertDiffCards,
} from "./fileChangeCards";
import {
  adapterMarkStepCompletedByReviewer,
  adapterOnNotification,
  adapterOnSession,
  adapterProcessDeadMessage,
  adapterSeedPlanSteps,
  acknowledgeResumeAccepted,
  createRecoveryState,
  evaluateHardFailure,
  onStreamRetryRecovered,
  onStreamRetrySignal,
  onTurnIdle,
  onTurnStart,
  onUserAbort,
  turnStateLabelZh,
  type RecoveryManagerState,
  type RecoverySuggestion,
} from "./runtime";
import {
  createTurnTrace,
  estimateCostCny,
  formatDuration,
  formatTraceSummary,
  parseTokenUsage,
  pushTimeline,
  type TurnTrace,
} from "./turnTelemetry";
import {
  MAX_IMAGE_ATTACHMENTS,
  attachmentFromFile,
  attachmentFromPicked,
  buildTurnInput,
  formatAttachmentSummary,
  mergeAttachments,
  type ImageAttachment,
} from "./imageAttachments";
import {
  DEFAULT_THREAD_SANDBOX,
  WORKSPACE_WRITE_SANDBOX_POLICY,
  isReadOnlySandbox,
  sandboxLabelZh,
} from "./sandbox";
import { ContextCircle, type ContextUsage } from "./contextCircle";

type ChatRole =
  | "user"
  | "assistant"
  | "system"
  | "tool"
  | "thinking"
  | "plan"
  | "recovery"
  | "trace";

type ChatMessage = {
  id: string;
  role: ChatRole;
  text: string;
  streaming?: boolean;
  collapsed?: boolean;
  /** Structured plan payload when role === "plan". */
  plan?: ExecutionPlan | null;
  planRaw?: string;
  planStatus?: PlanStatus;
  /** Original user request this plan answers. */
  planUserRequest?: string;
  /** Per-step results while / after multi-step execution. */
  planResults?: StepResult[];
  /** 0-based index of the step currently running or paused. */
  planStepIndex?: number;
  /** Recovery gate card rendered as the latest chat item. */
  recoveryGate?: {
    grade: string;
    prompt: string;
    reportReasons: string[];
    auto?: boolean;
  };
  /** Per-turn observability (trace / timeline / tokens / tool timings). */
  turnTrace?: TurnTrace;
  /** User-attached images for this bubble (preview + re-send). */
  images?: ImageAttachment[];
};

type TurnPhase =
  | "idle"
  | "planning"
  | "executing"
  | "reviewing"
  | "verifying"
  | "step_paused";

type PlanRunPhase =
  | "running"
  | "reviewing"
  | "verifying"
  | "paused"
  | "done"
  | "aborted";

type PauseReason =
  | "step_failed"
  | "review_hard"
  | "review_soft"
  | "review_parse";

/** Active multi-step plan execution (Phase 3–4). */
type PlanRunState = {
  planMsgId: string;
  userRequest: string;
  plan: ExecutionPlan;
  currentIndex: number;
  phase: PlanRunPhase;
  results: StepResult[];
  /** Paths observed during the in-flight step turn. */
  turnFiles: string[];
  errorMessage?: string;
  rollbackSuggestion?: string | null;
  /** Step result waiting on / just finished Phase 4 review. */
  pendingResult?: StepResult;
  lastReview?: StepReview;
  pauseReason?: PauseReason;
  /** Injected into the next step turn when user chooses Fix. */
  fixReview?: StepReview | null;
  /** Phase 5: suggested build/test/lint/git commands for the UI panel. */
  verifySuggestions?: VerifySuggestion[];
  /** Commands requested in the last verify turn. */
  verifyCommands?: string[];
  /** Truncated verify-turn report injected into Fix / Retry prompts. */
  verifyFeedback?: string | null;
  /** Where to return after a Phase 5 verify turn. */
  verifyResumePhase?: "paused" | "done";
};

type ThreadSummary = {
  id: string;
  preview?: string | null;
  modelProvider?: string | null;
  updatedAt?: number | null;
  cwd?: string | null;
};

/** Right-click menu over the session sidebar. */
type SessionCtxMenu =
  | { kind: "list"; x: number; y: number }
  | { kind: "thread"; x: number; y: number; threadId: string; preview?: string | null };

type PendingThreadDelete = {
  threadId: string;
  preview?: string | null;
};

type PendingThreadRename = {
  threadId: string;
  currentName: string;
};

type ApprovalRequest = {
  id: unknown;
  method: string;
  params: Record<string, unknown>;
};

type ServerNotification = {
  method: string;
  params: any;
  seq?: number;
};

const DEFAULT_MODEL = AUTO_MODEL_ID;

const LAST_THREAD_KEY = "codex-qwen-last-thread-id";
/** Approval gate preference: ask every time, or auto-accept non-high-risk. */
const APPROVAL_PREF_KEY = "codex-qwen-approval-pref";
/** Local-only display names for threads (app-server has no rename RPC). */
const THREAD_NAMES_KEY = "codex-qwen-thread-names";

function loadThreadNames(): Record<string, string> {
  try {
    const v = localStorage.getItem(THREAD_NAMES_KEY);
    return v ? (JSON.parse(v) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function persistThreadName(id: string, name: string) {
  try {
    const map = loadThreadNames();
    const trimmed = name.trim();
    if (trimmed) map[id] = trimmed;
    else delete map[id];
    localStorage.setItem(THREAD_NAMES_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota / private mode */
  }
}


type ApprovalPref = "ask" | "auto_safe";

function loadApprovalPref(): ApprovalPref {
  try {
    const v = localStorage.getItem(APPROVAL_PREF_KEY);
    if (v === "auto_safe" || v === "ask") return v;
  } catch {
    /* ignore */
  }
  return "ask";
}

function saveApprovalPref(pref: ApprovalPref) {
  try {
    localStorage.setItem(APPROVAL_PREF_KEY, pref);
  } catch {
    /* ignore quota / private mode */
  }
}

function approvalRequestSummary(req: ApprovalRequest): string {
  const p = req.params || {};
  if (req.method.includes("commandExecution")) {
    return String(p.command ?? JSON.stringify(p));
  }
  if (req.method.includes("fileChange")) {
    return String(p.reason ?? JSON.stringify(p));
  }
  return JSON.stringify(p);
}

/** True when pref says auto-approve and the request is not high-danger. */
function shouldAutoApproveRequest(
  pref: ApprovalPref,
  req: ApprovalRequest,
): boolean {
  if (pref !== "auto_safe") return false;
  const danger = matchDangerousCommand(approvalRequestSummary(req));
  return !isHighDanger(danger);
}

type ThreadItemLike = {
  type?: string;
  id?: string;
  text?: string;
  content?: unknown;
  summary?: unknown;
  changes?: unknown;
  status?: unknown;
  path?: unknown;
};

type TurnLike = {
  id?: string;
  items?: ThreadItemLike[];
};

type ThreadLike = {
  id?: string;
  preview?: string | null;
  name?: string | null;
  modelProvider?: string | null;
  updatedAt?: number | null;
  cwd?: string | null;
  turns?: TurnLike[];
};

function roleLabel(role: ChatRole): string {
  switch (role) {
    case "user":
      return "用户";
    case "assistant":
      return "助手";
    case "system":
      return "系统";
    case "tool":
      return "工具";
    case "thinking":
      return "思考";
    case "plan":
      return "计划";
    case "recovery":
      return "恢复";
    case "trace":
      return "执行轨迹";
    default:
      return role;
  }
}

function severityLabel(severity: string): string {
  if (severity === "hard") return "严重";
  if (severity === "soft") return "提示";
  return severity;
}

function verifyCategoryLabel(category: string): string {
  switch (category) {
    case "build":
      return "构建";
    case "test":
      return "测试";
    case "lint":
      return "检查";
    case "git":
      return "版本";
    case "deps":
      return "依赖";
    default:
      return category;
  }
}

function loadLastThreadId(): string | null {
  try {
    return localStorage.getItem(LAST_THREAD_KEY);
  } catch {
    return null;
  }
}

function saveLastThreadId(id: string | null) {
  try {
    if (id) localStorage.setItem(LAST_THREAD_KEY, id);
    else localStorage.removeItem(LAST_THREAD_KEY);
  } catch {
    /* ignore quota / private mode */
  }
}

function uid(prefix: string) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

async function rpc<T = any>(method: string, params: unknown = {}): Promise<T> {
  return invoke<T>("rpc_request", { method, params });
}

function userInputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string") return p.text;
      if (typeof p.text === "string") return p.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Parse Qwen-style think tags; searches case-insensitively, slices original text. */
function parseThinkTags(raw: string): {
  thinking: string;
  answer: string;
  inThink: boolean;
} {
  const openTags = ["<think>", "<thinking>", "<reasoning>"];
  const closeTags = ["</think>", "</thinking>", "</reasoning>"];
  const haystack = raw.toLowerCase();
  let answer = "";
  let thinking = "";
  let inThink = false;
  let i = 0;
  while (i < raw.length) {
    if (!inThink) {
      let nextOpen = -1;
      let openLen = 0;
      for (const tag of openTags) {
        const at = haystack.indexOf(tag, i);
        if (at !== -1 && (nextOpen === -1 || at < nextOpen)) {
          nextOpen = at;
          openLen = tag.length;
        }
      }
      if (nextOpen === -1) {
        answer += raw.slice(i);
        break;
      }
      answer += raw.slice(i, nextOpen);
      inThink = true;
      i = nextOpen + openLen;
    } else {
      let nextClose = -1;
      let closeLen = 0;
      for (const tag of closeTags) {
        const at = haystack.indexOf(tag, i);
        if (at !== -1 && (nextClose === -1 || at < nextClose)) {
          nextClose = at;
          closeLen = tag.length;
        }
      }
      if (nextClose === -1) {
        thinking += raw.slice(i);
        break;
      }
      thinking += raw.slice(i, nextClose);
      inThink = false;
      i = nextClose + closeLen;
    }
  }
  return { thinking, answer, inThink };
}

function splitThinkTags(raw: string): { thinking: string; answer: string } {
  const { thinking, answer } = parseThinkTags(raw);
  return {
    thinking: thinking.trim(),
    answer: answer.replace(/\n{3,}/g, "\n\n").trim(),
  };
}

/** Map persisted app-server turns into chat bubbles (user / assistant / thinking). */
function messagesFromTurns(turns: TurnLike[] | undefined | null): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const turn of turns ?? []) {
    for (const item of turn.items ?? []) {
      const type = String(item.type ?? "");
      const id = String(item.id ?? uid("item"));
      if (type === "userMessage") {
        const text = userInputText(item.content).trim();
        if (text) out.push({ id, role: "user", text });
        continue;
      }
      if (type === "agentMessage") {
        const raw = String(item.text ?? "");
        const { thinking, answer } = splitThinkTags(raw);
        if (thinking) {
          out.push({
            id: `thinking_${id}`,
            role: "thinking",
            text: thinking,
            collapsed: true,
          });
        }
        if (answer) out.push({ id, role: "assistant", text: answer });
        else if (!thinking && raw.trim()) {
          out.push({ id, role: "assistant", text: raw.trim() });
        }
        continue;
      }
      if (type === "reasoning") {
        const summary = Array.isArray(item.summary)
          ? item.summary.filter((s): s is string => typeof s === "string")
          : [];
        const content = Array.isArray(item.content)
          ? item.content.filter((s): s is string => typeof s === "string")
          : typeof item.content === "string"
            ? [item.content]
            : [];
        const text = [...summary, ...content].filter(Boolean).join("\n\n").trim();
        if (text) {
          out.push({
            id: `thinking_${id}`,
            role: "thinking",
            text,
            collapsed: true,
          });
        }
      }
    }
  }
  return out;
}

/** Collect fileChange items from persisted turns into Cursor-like cards. */
function diffsFromTurns(turns: TurnLike[] | undefined | null): FileDiffCard[] {
  let cards: FileDiffCard[] = [];
  for (const turn of turns ?? []) {
    for (const item of turn.items ?? []) {
      const type = String(item.type ?? "");
      if (type === "fileChange" || type === "file_change") {
        cards = upsertDiffCards(cards, cardsFromFileChangeItem(item));
      }
    }
  }
  return cards;
}

async function loadThreadHistory(threadId: string): Promise<ChatMessage[]> {
  try {
    const read = await rpc<{ thread?: ThreadLike }>("thread/read", {
      threadId,
      includeTurns: true,
    });
    const fromRead = messagesFromTurns(read?.thread?.turns);
    if (fromRead.length) return fromRead;
  } catch {
    /* fall through to empty */
  }
  return [];
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const [keyStatus, setKeyStatus] = useState<ProviderKeyStatus>(() =>
    emptyKeyStatus(),
  );
  const [error, setError] = useState<string | null>(null);
  /** Stream Recovery Layer UI (P0) — confirm gate lives in chat, not a top banner. */
  const [resumeGate, setResumeGate] = useState<{
    grade: string;
    prompt: string;
    auto?: boolean;
    reportReasons: string[];
  } | null>(null);
  const recoveryRef = useRef<RecoveryManagerState>(createRecoveryState());
  const recoveryInstanceId = useRef(`coder-${Math.random().toString(36).slice(2, 6)}`);
  const resumeCountRef = useRef(0);
  const turnTraceRef = useRef<TurnTrace | null>(null);
  const toolStartAtRef = useRef<Map<string, { name: string; at: number }>>(
    new Map(),
  );
  const RECOVERY_MSG_ID = "recovery_gate_latest";
  const TRACE_MSG_ID = "turn_trace_latest";

  function needsUserConfirm(m: ChatMessage): boolean {
    if (m.role === "recovery") return true;
    if (m.role !== "plan") return false;
    return (
      m.planStatus === "draft" ||
      m.planStatus === "parse_error" ||
      m.planStatus === "paused"
    );
  }

  /** Keep observability + confirm/continue dialogs as the latest chat items. */
  function pinTailMessages(msgs: ChatMessage[]): ChatMessage[] {
    const recovery = msgs.filter((m) => m.role === "recovery");
    const traces = msgs.filter((m) => m.role === "trace");
    const actionable = msgs.filter(
      (m) => m.role !== "recovery" && m.role !== "trace" && needsUserConfirm(m),
    );
    const mid = msgs.filter(
      (m) =>
        m.role !== "recovery" &&
        m.role !== "trace" &&
        !needsUserConfirm(m),
    );
    return [...mid, ...traces, ...actionable, ...recovery];
  }
  const [cwd, setCwd] = useState<string>("");
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [provider, setProvider] = useState(DEFAULT_PROVIDER);
  const [autoHint, setAutoHint] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>(MODEL_IDS);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadNames, setThreadNames] = useState<Record<string, string>>(
    () => loadThreadNames(),
  );
  const [threadId, setThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([]);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [diffs, setDiffs] = useState<FileDiffCard[]>([]);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  /** When on, normal sends run a planner turn before execution. */
  const [planThenExecute, setPlanThenExecute] = useState(true);
  /** Inline edit buffer for a draft plan card. */
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [editPlanText, setEditPlanText] = useState("");
  /** Inline edit / resend for a previously sent user bubble. */
  const [editingUserMsgId, setEditingUserMsgId] = useState<string | null>(null);
  const [editUserText, setEditUserText] = useState("");
  const [turnPhase, setTurnPhase] = useState<TurnPhase>("idle");
  const [planRun, setPlanRun] = useState<PlanRunState | null>(null);
  const [workspaceProbe, setWorkspaceProbe] = useState<WorkspaceProbe>(() =>
    emptyProbe(),
  );
  /** Explicit ack required before accepting high-danger shell approvals. */
  const [dangerAck, setDangerAck] = useState(false);
  /** Whether AI must ask before ordinary (non-high-risk) operations. */
  const [approvalPref, setApprovalPref] = useState<ApprovalPref>(loadApprovalPref);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  /** Active thread sandbox label (from thread/start|resume). */
  const [sandboxLabel, setSandboxLabel] = useState("沙盒未知");
  const [sessionCtxMenu, setSessionCtxMenu] = useState<SessionCtxMenu | null>(
    null,
  );
  const [pendingThreadDelete, setPendingThreadDelete] =
    useState<PendingThreadDelete | null>(null);
  const [pendingThreadRename, setPendingThreadRename] =
    useState<PendingThreadRename | null>(null);
  const [renameText, setRenameText] = useState("");
  const [deletingThread, setDeletingThread] = useState(false);
  /** Latest context-window usage (used tokens vs model context window). */
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const appRef = useRef<HTMLDivElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionCtxMenuRef = useRef<HTMLDivElement | null>(null);
  const streamMap = useRef<Map<string, string>>(new Map());
  const thinkingMap = useRef<Map<string, string>>(new Map());
  const rawAssistantMap = useRef<Map<string, string>>(new Map());
  /** Last applied agentMessage delta per item — skip consecutive identical chunks. */
  const lastAssistantDeltaMap = useRef<Map<string, string>>(new Map());
  /** Dedup notification seq ids if a wake somehow redelivers the same batch item. */
  const seenNotifSeq = useRef<Set<number>>(new Set());
  const inThinkMap = useRef<Map<string, boolean>>(new Map());
  /** In-memory cache so switching sessions keeps UI history without re-fetch. */
  const messageCache = useRef<Map<string, ChatMessage[]>>(new Map());
  const threadIdRef = useRef<string | null>(null);
  /** Isolated thread hosting the current step review turn (P0: keep review
   *  history out of the coding thread's server-side incremental context). */
  const reviewThreadIdRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // True while the user is near the bottom; new messages auto-scroll only then,
  // so reading older messages isn't interrupted by streaming tokens.
  const stickToBottomRef = useRef(true);
  const turnPhaseRef = useRef<TurnPhase>("idle");
  const activePlanMsgIdRef = useRef<string | null>(null);
  const pendingUserRequestRef = useRef<string>("");
  const planRunRef = useRef<PlanRunState | null>(null);
  const modelRef = useRef(model);
  const providerRef = useRef(provider);
  const cwdRef = useRef(cwd);
  const workspaceProbeRef = useRef(workspaceProbe);
  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const dictationBaseRef = useRef("");
  const dictationFinalRef = useRef("");
  const inputRef = useRef(input);
  const approvalPrefRef = useRef(approvalPref);
  const moreRootRef = useRef<HTMLDivElement>(null);
  /** Always point at latest handler — mount effect listens once. */
  const handleNotificationRef = useRef<(note: ServerNotification) => void>(
    () => undefined,
  );

  useEffect(() => {
    approvalPrefRef.current = approvalPref;
  }, [approvalPref]);

  // A fresh thread has no context usage yet; drop the previous thread's ring.
  useEffect(() => {
    setContextUsage(null);
  }, [threadId]);

  useEffect(() => {
    if (!moreOpen && !settingsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        moreRootRef.current &&
        !moreRootRef.current.contains(e.target as Node)
      ) {
        setMoreOpen(false);
        setSettingsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMoreOpen(false);
        setSettingsOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen, settingsOpen]);

  useEffect(() => {
    if (!sessionCtxMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        sessionCtxMenuRef.current &&
        !sessionCtxMenuRef.current.contains(e.target as Node)
      ) {
        setSessionCtxMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSessionCtxMenu(null);
    };
    const onScroll = () => setSessionCtxMenu(null);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [sessionCtxMenu]);

  const setPhase = useCallback((phase: TurnPhase) => {
    turnPhaseRef.current = phase;
    setTurnPhase(phase);
  }, []);

  /** Resolve Auto → concrete model; keep provider in sync for wire calls. */
  const pickWire = useCallback((userText: string): AutoPick => {
    const pick = resolveWireModel(
      modelRef.current,
      userText,
      workspaceProbeRef.current,
    );
    if (isAutoModel(modelRef.current)) {
      setAutoHint(pick.label);
    } else {
      setAutoHint(null);
    }
    if (providerRef.current !== pick.provider) {
      providerRef.current = pick.provider;
      setProvider(pick.provider);
    }
    return pick;
  }, []);

  const syncPlanRun = useCallback((next: PlanRunState | null) => {
    planRunRef.current = next;
    setPlanRun(next);
  }, []);

  const patchPlanMessage = useCallback(
    (
      planMsgId: string,
      patch: Partial<ChatMessage> & {
        planStatus?: PlanStatus;
        planResults?: StepResult[];
        planStepIndex?: number;
      },
    ) => {
      setMessages((msgs) =>
        pinTailMessages(
          msgs.map((m) => (m.id === planMsgId ? { ...m, ...patch } : m)),
        ),
      );
    },
    [],
  );

  const planRunBlocksComposer =
    planRun != null &&
    (planRun.phase === "running" ||
      planRun.phase === "reviewing" ||
      planRun.phase === "verifying" ||
      planRun.phase === "paused");

  useEffect(() => {
    threadIdRef.current = threadId;
  }, [threadId]);

  useEffect(() => {
    modelRef.current = model;
  }, [model]);

  useEffect(() => {
    providerRef.current = provider;
  }, [provider]);

  useEffect(() => {
    inputRef.current = input;
  }, [input]);

  const speechSupported = useMemo(() => {
    if (typeof window === "undefined") return false;
    return Boolean(window.SpeechRecognition ?? window.webkitSpeechRecognition);
  }, []);

  const stopDictation = useCallback(() => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        rec.stop();
      } catch {
        /* already stopped */
      }
    }
    setListening(false);
  }, []);

  const toggleDictation = useCallback(() => {
    if (!speechSupported) return;
    if (listening) {
      stopDictation();
      return;
    }
    const Ctor = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    if (!Ctor) return;

    const joinSpeech = (left: string, right: string) => {
      if (!left) return right;
      if (!right) return left;
      if (/\s$/.test(left) || /^\s/.test(right)) return left + right;
      return `${left} ${right}`;
    };

    const rec = new Ctor();
    rec.lang = "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    dictationBaseRef.current = inputRef.current;
    dictationFinalRef.current = "";

    rec.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? "";
        if (result.isFinal) {
          dictationFinalRef.current += text;
        } else {
          interim += text;
        }
      }
      setInput(
        joinSpeech(
          joinSpeech(dictationBaseRef.current, dictationFinalRef.current),
          interim,
        ),
      );
    };
    rec.onerror = () => {
      recognitionRef.current = null;
      setListening(false);
    };
    rec.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setListening(false);
    }
  }, [listening, speechSupported, stopDictation]);

  useEffect(() => {
    return () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        try {
          rec.abort();
        } catch {
          /* ignore */
        }
      }
    };
  }, []);

  useEffect(() => {
    if (busy || planRunBlocksComposer) {
      stopDictation();
    }
  }, [busy, planRunBlocksComposer, stopDictation]);

  useEffect(() => {
    cwdRef.current = cwd;
  }, [cwd]);

  useEffect(() => {
    workspaceProbeRef.current = workspaceProbe;
  }, [workspaceProbe]);

  useEffect(() => {
    let cancelled = false;
    async function probe() {
      if (!cwd.trim()) {
        setWorkspaceProbe(emptyProbe());
        return;
      }
      try {
        const raw = await invoke<unknown>("probe_workspace", { cwd });
        if (!cancelled) {
          setWorkspaceProbe(normalizeWorkspaceProbe(raw, cwd));
        }
      } catch {
        if (!cancelled) {
          setWorkspaceProbe(emptyProbe(cwd));
        }
      }
    }
    void probe();
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  useEffect(() => {
    setDangerAck(false);
  }, [approval]);

  const appendLog = useCallback((line: string) => {
    setLogs((prev) => [...prev.slice(-80), line]);
  }, []);

  const ensureWritableSandbox = useCallback(
    async (threadId: string, sandbox: unknown) => {
      setSandboxLabel(sandboxLabelZh(sandbox));
      if (!isReadOnlySandbox(sandbox)) return sandbox;
      const next = {
        type: "workspaceWrite" as const,
        writableRoots: WORKSPACE_WRITE_SANDBOX_POLICY.writableRoots,
        networkAccess: WORKSPACE_WRITE_SANDBOX_POLICY.networkAccess,
        excludeTmpdirEnvVar:
          WORKSPACE_WRITE_SANDBOX_POLICY.excludeTmpdirEnvVar,
        excludeSlashTmp: WORKSPACE_WRITE_SANDBOX_POLICY.excludeSlashTmp,
      };
      try {
        await rpc("thread/settings/update", {
          threadId,
          sandboxPolicy: WORKSPACE_WRITE_SANDBOX_POLICY,
        });
        setSandboxLabel(sandboxLabelZh(next));
        appendLog("已将会话沙盒从 read-only 升级为 workspace-write");
        return next;
      } catch (err) {
        appendLog(`升级沙盒失败（仍为只读）：${err}`);
        return sandbox;
      }
    },
    [appendLog],
  );

  const cacheMessages = useCallback((id: string | null, msgs: ChatMessage[]) => {
    if (!id) return;
    messageCache.current.set(id, msgs);
  }, []);

  const clearStreamState = useCallback(() => {
    streamMap.current.clear();
    thinkingMap.current.clear();
    rawAssistantMap.current.clear();
    lastAssistantDeltaMap.current.clear();
    inThinkMap.current.clear();
  }, []);

  const refreshThreads = useCallback(async (): Promise<ThreadSummary[]> => {
    try {
      const result = await rpc<{ data?: ThreadSummary[] }>("thread/list", {
        limit: 40,
        sortKey: "updated_at",
        sortDirection: "desc",
      });
      const data = result?.data ?? [];
      setThreads(data);
      return data;
    } catch (err) {
      appendLog(`thread/list failed: ${err}`);
      return [];
    }
  }, [appendLog]);

  /** 按 cwd 把会话聚成「工作区 → 会话」两层；无 cwd 的归「未分组」。 */
  const workspaceGroups = useMemo(() => {
    const map = new Map<string, ThreadSummary[]>();
    for (const t of threads) {
      const key = t.cwd ?? "";
      const list = map.get(key);
      if (list) list.push(t);
      else map.set(key, [t]);
    }
    return Array.from(map.entries()).map(([cwd, list]) => {
      const folderName = cwd
        ? cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd
        : "未分组";
      return { cwd, folderName, threads: list };
    });
  }, [threads]);

  const applyThreadHistory = useCallback(
    (
      id: string,
      msgs: ChatMessage[],
      meta?: {
        cwd?: string | null;
        sandbox?: unknown;
        diffs?: FileDiffCard[];
      },
    ) => {
      setThreadId(id);
      saveLastThreadId(id);
      setMessages(msgs);
      cacheMessages(id, msgs);
      setDiffs(meta?.diffs ?? []);
      clearStreamState();
      if (meta?.cwd) setCwd(String(meta.cwd));
      if (meta?.sandbox !== undefined) {
        setSandboxLabel(sandboxLabelZh(meta.sandbox));
      }
    },
    [cacheMessages, clearStreamState],
  );

  const startBridge = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      const keys = await invoke<ProviderKeyStatus>("provider_key_status");
      setKeyStatus(keys);
      await invoke("bridge_start");
      setReady(true);
      setModels(MODEL_IDS);
      setModel(DEFAULT_MODEL);
      const defaultPreset = presetForModel(DEFAULT_MODEL);
      setProvider(defaultPreset?.provider ?? DEFAULT_PROVIDER);
      const listed = await refreshThreads();
      appendLog(
        `app-server ready (api key ${keys.dashscope ? "set" : "missing"})`,
      );
      const lastId = loadLastThreadId();
      const restoreId =
        (lastId && listed.some((t) => t.id === lastId) ? lastId : null) ??
        listed[0]?.id ??
        null;
      if (restoreId) {
        // Fire-and-forget restore; resumeThread is defined below via closure update.
        void (async () => {
          try {
            const result = await rpc<{
              thread?: ThreadLike;
              sandbox?: unknown;
              cwd?: string;
            }>("thread/resume", { threadId: restoreId });
            const thread = result?.thread;
            let msgs = messagesFromTurns(thread?.turns);
            if (!msgs.length) msgs = await loadThreadHistory(restoreId);
            const sandbox = await ensureWritableSandbox(
              restoreId,
              result?.sandbox,
            );
            applyThreadHistory(restoreId, msgs, {
              cwd: thread?.cwd ?? result?.cwd,
              sandbox,
              diffs: diffsFromTurns(thread?.turns),
            });
            appendLog(`restored session ${restoreId.slice(0, 8)}… (${msgs.length} msgs)`);
          } catch (err) {
            appendLog(`auto-resume failed: ${err}`);
          }
        })();
      }
    } catch (err) {
      setError(String(err));
      setReady(false);
    } finally {
      setStarting(false);
    }
  }, [appendLog, applyThreadHistory, ensureWritableSandbox, refreshThreads]);

  useEffect(() => {
    // Tauri 2 keeps JS listen() handlers in the Rust backend. Vite HMR / reload
    // often leaves orphaned listeners, so emitting full payloads would apply each
    // delta N times. Bridge now queues payloads; we only wake + drain atomically.
    let alive = true;
    let drainingNotifs = false;
    let pendingNotifDrain = false;
    let drainingReqs = false;
    let pendingReqDrain = false;

    const drainNotifications = async () => {
      if (!alive) return;
      if (drainingNotifs) {
        pendingNotifDrain = true;
        return;
      }
      drainingNotifs = true;
      try {
        do {
          pendingNotifDrain = false;
          const batch = await invoke<
            Array<ServerNotification & { seq?: number }>
          >("drain_notifications");
          if (!alive) return;
          for (const note of batch) {
            const seq = note.seq;
            if (typeof seq === "number") {
              if (seenNotifSeq.current.has(seq)) continue;
              seenNotifSeq.current.add(seq);
              if (seenNotifSeq.current.size > 8000) {
                seenNotifSeq.current.clear();
              }
            }
            handleNotificationRef.current(note);
          }
        } while (pendingNotifDrain && alive);
      } catch (err) {
        if (alive) appendLog(`drain_notifications failed: ${err}`);
      } finally {
        drainingNotifs = false;
      }
    };

    const drainServerRequests = async () => {
      if (!alive) return;
      if (drainingReqs) {
        pendingReqDrain = true;
        return;
      }
      drainingReqs = true;
      try {
        do {
          pendingReqDrain = false;
          const batch = await invoke<ApprovalRequest[]>("drain_server_requests");
          if (!alive) return;
          for (const req of batch) {
            if (shouldAutoApproveRequest(approvalPrefRef.current, req)) {
              try {
                await invoke("rpc_respond", {
                  id: req.id,
                  result: { decision: "accept" },
                });
                appendLog(
                  `自动批准（非高危）: ${req.method} — ${truncateText(approvalRequestSummary(req), 120)}`,
                );
              } catch (err) {
                appendLog(`自动批准失败，改为手动审批: ${err}`);
                setApproval(req);
              }
            } else {
              setApproval(req);
            }
          }
        } while (pendingReqDrain && alive);
      } catch (err) {
        if (alive) appendLog(`drain_server_requests failed: ${err}`);
      } finally {
        drainingReqs = false;
      }
    };

    const unlistenNotifP = listen("codex://notification", () => {
      void drainNotifications();
    });
    const unlistenReqP = listen("codex://server-request", () => {
      void drainServerRequests();
    });
    const unlistenLogP = listen<{ level?: string; message?: string }>(
      "codex://log",
      (event) => {
        appendLog(
          `[${event.payload.level ?? "log"}] ${event.payload.message ?? ""}`,
        );
      },
    );

    // Poll as a safety net if a wake was lost under stacked listeners.
    const poll = window.setInterval(() => {
      void drainNotifications();
      void drainServerRequests();
    }, 250);

    (async () => {
      await Promise.all([unlistenNotifP, unlistenReqP, unlistenLogP]);
      if (!alive) return;
      await startBridge();
      void drainNotifications();
      void drainServerRequests();
    })();

    return () => {
      alive = false;
      window.clearInterval(poll);
      void unlistenNotifP.then((u) => u());
      void unlistenReqP.then((u) => u());
      void unlistenLogP.then((u) => u());
      invoke("bridge_stop").catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onScroll = () => {
      stickToBottomRef.current =
        el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (stickToBottomRef.current) {
      listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
    }
  }, [messages, diffs]);

  useEffect(() => {
    if (threadId) cacheMessages(threadId, messages);
  }, [threadId, messages, cacheMessages]);

  /** Insert/update a thinking bubble; stay expanded while tokens arrive. */
  function upsertThinkingMessage(itemId: string, text: string, streaming: boolean) {
    const id = `thinking_${itemId}`;
    thinkingMap.current.set(id, text);
    if (!text.trim() && !streaming) return;
    setMessages((msgs) => {
      const idx = msgs.findIndex((m) => m.id === id);
      if (idx >= 0) {
        const copy = [...msgs];
        copy[idx] = {
          ...copy[idx],
          text,
          streaming,
          // 默认折叠；仅当用户曾显式展开（collapsed === false）时保持展开。
          collapsed: copy[idx].collapsed ?? true,
        };
        return pinTailMessages(copy);
      }
      return pinTailMessages([
        ...msgs,
        {
          id,
          role: "thinking",
          text,
          streaming,
          collapsed: true,
        },
      ]);
    });
  }

  /** Split Qwen-style <think>…</think> (and variants) out of assistant text into thinking UI. */
  function applyAssistantDeltaWithThinkTags(itemId: string, delta: string) {
    if (!delta) return;
    // Defense in depth: consecutive identical multi-char chunks are almost
    // always double-delivery (stacked listeners / duplicate SSE), not intentional
    // repetition. Single-char repeats like "哈哈" as 哈+哈 still apply.
    const lastDelta = lastAssistantDeltaMap.current.get(itemId);
    if (lastDelta === delta && delta.length >= 2) {
      return;
    }
    lastAssistantDeltaMap.current.set(itemId, delta);

    const planning = turnPhaseRef.current === "planning";
    const reviewing = turnPhaseRef.current === "reviewing";
    const rawPrev = rawAssistantMap.current.get(itemId) ?? "";
    const raw = rawPrev + delta;
    rawAssistantMap.current.set(itemId, raw);

    // Re-parse the full buffer each delta (do not append onto prior map text).
    const { thinking, answer, inThink } = parseThinkTags(raw);
    inThinkMap.current.set(itemId, inThink);
    thinkingMap.current.set(`thinking_${itemId}`, thinking);
    // Strip tags from visible assistant text; always keep for plan parse.
    const cleaned = answer.replace(/\n{3,}/g, "\n\n");
    streamMap.current.set(itemId, cleaned);

    // Live thinking UI for every turn phase (planning/review hide only the JSON answer).
    if (thinking.trim() || inThink) {
      upsertThinkingMessage(itemId, thinking, /*streaming*/ true);
    }

    // During planning, only refresh the plan placeholder — hide raw JSON bubble.
    if (planning) {
      const planId = activePlanMsgIdRef.current;
      if (planId) {
        setMessages((msgs) =>
          msgs.map((m) =>
            m.id === planId
              ? {
                  ...m,
                  text: cleaned.trim()
                    ? `规划中…（已收到 ${cleaned.length} 字）`
                    : "正在规划…",
                  planStatus: "streaming" as PlanStatus,
                }
              : m,
          ),
        );
      }
      return;
    }

    // During Phase 4 review, keep JSON off-chat; update plan card progress only.
    if (reviewing) {
      const run = planRunRef.current;
      if (run) {
        patchPlanMessage(run.planMsgId, {
          planStatus: "reviewing",
          text: cleaned.trim()
            ? `审查中 Step ${run.currentIndex + 1}/${run.plan.steps.length}（${cleaned.length} 字）`
            : `审查中 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
        });
      }
      return;
    }

    if (cleaned || !thinking.trim()) {
      setMessages((msgs) => {
        const idx = msgs.findIndex((m) => m.id === itemId);
        if (idx >= 0) {
          const copy = [...msgs];
          copy[idx] = { ...copy[idx], text: cleaned, streaming: true };
          return pinTailMessages(copy);
        }
        if (!cleaned) return msgs;
        return pinTailMessages([
          ...msgs,
          { id: itemId, role: "assistant", text: cleaned, streaming: true },
        ]);
      });
    }
  }

  function upsertThinkingDelta(itemId: string, delta: string) {
    if (!delta) return;
    const id = `thinking_${itemId}`;
    const prev = thinkingMap.current.get(id) ?? "";
    upsertThinkingMessage(itemId, prev + delta, /*streaming*/ true);
  }

  function finalizeThinking(itemId: string, text?: string) {
    const id = `thinking_${itemId}`;
    if (text != null) thinkingMap.current.set(id, text);
    const finalText = thinkingMap.current.get(id) ?? text ?? "";
    if (!finalText.trim()) return;
    setMessages((msgs) => {
      const idx = msgs.findIndex((m) => m.id === id);
      if (idx >= 0) {
        const copy = [...msgs];
        copy[idx] = {
          ...copy[idx],
          text: finalText,
          streaming: false,
          collapsed: true,
        };
        return pinTailMessages(copy);
      }
      return pinTailMessages([
        ...msgs,
        { id, role: "thinking", text: finalText, collapsed: true },
      ]);
    });
  }

  function finalizeAssistant(itemId: string, text?: string) {
    // Prefer already-stripped streamed text; re-parse if only final payload has tags.
    const streamed = streamMap.current.get(itemId);
    if (
      text != null &&
      !streamed &&
      /<\/?(?:think|thinking|reasoning)>/i.test(text)
    ) {
      rawAssistantMap.current.delete(itemId);
      inThinkMap.current.delete(itemId);
      applyAssistantDeltaWithThinkTags(itemId, text);
    } else if (text != null && !streamed) {
      streamMap.current.set(itemId, text);
    }
    const finalText = streamMap.current.get(itemId) ?? text ?? "";
    if (
      turnPhaseRef.current === "planning" ||
      turnPhaseRef.current === "reviewing" ||
      turnPhaseRef.current === "verifying"
    ) {
      // Keep streamMap only; plan/verify cards are finalized on turn/completed.
      return;
    }
    setMessages((msgs) => {
      const idx = msgs.findIndex((m) => m.id === itemId);
      if (idx >= 0) {
        const copy = [...msgs];
        copy[idx] = { ...copy[idx], text: finalText, streaming: false };
        return pinTailMessages(copy);
      }
      return pinTailMessages([
        ...msgs,
        { id: itemId, role: "assistant", text: finalText },
      ]);
    });
    const tid = `thinking_${itemId}`;
    if (thinkingMap.current.get(tid)?.trim()) {
      finalizeThinking(itemId);
    }
  }

  function handleNotification(note: ServerNotification) {
    const { method, params } = note;
    if (method.includes("reasoning") || method.includes("Reasoning")) {
      appendLog(`notif ${method}`);
    }
    if (method === "item/started") {
      const item = params?.item;
      if (item?.type === "reasoning") {
        const itemId = String(item.id ?? params?.itemId ?? uid("r"));
        const existing = thinkingMap.current.get(`thinking_${itemId}`) ?? "";
        upsertThinkingMessage(itemId, existing, /*streaming*/ true);
      }
      if (item?.type === "fileChange" || item?.type === "file_change") {
        const cards = cardsFromFileChangeItem(item, "writing");
        for (const c of cards) recordStepTurnFile(c.path);
        setDiffs((d) => upsertDiffCards(d, cards));
      }
      {
        const t = String(item?.type ?? "");
        if (
          t === "commandExecution" ||
          t === "command_execution" ||
          t === "fileChange" ||
          t === "file_change" ||
          t === "mcpToolCall" ||
          t === "mcp_tool_call"
        ) {
          const callId = String(
            item?.callId ?? item?.call_id ?? item?.id ?? params?.itemId ?? "",
          );
          const name = String(item?.name ?? item?.tool ?? t);
          if (callId) {
            toolStartAtRef.current.set(callId, { name, at: Date.now() });
            bumpTrace((tr) =>
              pushTimeline(tr, {
                kind: "tool_start",
                label: `工具开始 · ${name}`,
                detail: callId.slice(0, 12),
              }),
            );
          }
        }
      }
      void adapterOnNotification(
        {
          threadId: threadIdRef.current,
          cwd: cwdRef.current || null,
          instanceId: recoveryInstanceId.current,
        },
        method,
        params,
        typeof note.seq === "number" ? note.seq : undefined,
      );
      return;
    }
    if (method === "item/fileChange/patchUpdated") {
      const itemId = String(params?.itemId ?? params?.id ?? uid("diff"));
      const changes = Array.isArray(params?.changes) ? params.changes : [];
      const cards = cardsFromFileChangeItem(
        { id: itemId, changes, status: "inProgress" },
        "writing",
      );
      for (const c of cards) recordStepTurnFile(c.path);
      setDiffs((d) => upsertDiffCards(d, cards));
      return;
    }
    if (method === "item/agentMessage/delta") {
      const itemId = String(params?.itemId ?? params?.id ?? uid("a"));
      // Protocol field is `delta` only (incremental). Never fall back to a
      // full `text` snapshot here — that would duplicate streamed content.
      const delta = typeof params?.delta === "string" ? params.delta : "";
      if (delta) applyAssistantDeltaWithThinkTags(itemId, delta);
      return;
    }
    if (
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta"
    ) {
      const itemId = String(params?.itemId ?? params?.id ?? uid("r"));
      const delta = String(params?.delta ?? params?.text ?? "");
      upsertThinkingDelta(itemId, delta);
      return;
    }
    if (method === "item/reasoning/summaryPartAdded") {
      const itemId = String(params?.itemId ?? params?.id ?? uid("r"));
      upsertThinkingDelta(itemId, "\n\n");
      return;
    }
    if (method === "item/completed") {
      const item = params?.item;
      if (item?.type === "agentMessage") {
        const itemId = String(item.id ?? params?.itemId ?? uid("a"));
        const text =
          item.text ??
          item.content?.map?.((c: any) => c.text).filter(Boolean).join("\n") ??
          streamMap.current.get(itemId) ??
          "";
        finalizeAssistant(itemId, text);
      }
      if (item?.type === "reasoning") {
        const itemId = String(item.id ?? params?.itemId ?? uid("r"));
        const summary = Array.isArray(item.summary)
          ? item.summary.join("\n")
          : "";
        const content = Array.isArray(item.content)
          ? item.content.join("\n")
          : "";
        const text =
          [summary, content].filter(Boolean).join("\n\n") ||
          thinkingMap.current.get(`thinking_${itemId}`) ||
          "";
        finalizeThinking(itemId, text);
      }
      if (item?.type === "fileChange" || item?.type === "file_change") {
        const cards = cardsFromFileChangeItem(item);
        for (const c of cards) recordStepTurnFile(c.path);
        setDiffs((d) => upsertDiffCards(d, cards));
      }
      {
        const t = String(item?.type ?? "");
        if (
          t === "commandExecution" ||
          t === "command_execution" ||
          t === "fileChange" ||
          t === "file_change" ||
          t === "mcpToolCall" ||
          t === "mcp_tool_call"
        ) {
          const callId = String(
            item?.callId ?? item?.call_id ?? item?.id ?? params?.itemId ?? "",
          );
          const name = String(item?.name ?? item?.tool ?? t);
          const started = callId ? toolStartAtRef.current.get(callId) : undefined;
          const durationMs = started ? Date.now() - started.at : undefined;
          if (callId) toolStartAtRef.current.delete(callId);
          bumpTrace((tr) => {
            let next = pushTimeline(tr, {
              kind: "tool_end",
              label: `工具结束 · ${name}`,
              detail: callId.slice(0, 12),
              durationMs,
            });
            if (durationMs != null) {
              next = {
                ...next,
                toolDurations: [
                  ...next.toolDurations,
                  { name, callId, durationMs },
                ],
              };
            }
            return next;
          });
        }
      }
      void adapterOnNotification(
        {
          threadId: threadIdRef.current,
          cwd: cwdRef.current || null,
          instanceId: recoveryInstanceId.current,
        },
        method,
        params,
        typeof note.seq === "number" ? note.seq : undefined,
      );
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      // Ignore notifications that belong to a thread we already left.
      if (
        params?.threadId &&
        threadIdRef.current &&
        params.threadId !== threadIdRef.current
      ) {
        return;
      }
      const tokens = parseTokenUsage(params);
      if (tokens) {
        bumpTrace((tr) => ({
          ...tr,
          turnId: params?.turnId ? String(params.turnId) : tr.turnId,
          tokens,
          costCny: estimateCostCny(tokens),
        }));
        const contextWindow = Number(
          params?.tokenUsage?.modelContextWindow ??
            params?.tokenUsage?.model_context_window ??
            0,
        );
        if (Number.isFinite(contextWindow) && contextWindow > 0) {
          setContextUsage({
            usedTokens: tokens.totalTokens,
            contextWindow,
            inputTokens: tokens.inputTokens,
            cachedInputTokens: tokens.cachedInputTokens,
            outputTokens: tokens.outputTokens,
            reasoningTokens: tokens.reasoningTokens,
          });
        }
      }
      return;
    }
    if (method === "turn/diff/updated") {
      // Protocol field is `diff` (aggregated turn unified diff).
      const unified = String(params?.diff ?? params?.unifiedDiff ?? "");
      if (!unified) return;
      for (const f of parseTurnUnifiedDiff(unified)) {
        recordStepTurnFile(f.path);
      }
      setDiffs((d) => mergeTurnDiffCards(d, unified));
      return;
    }
    if (method === "turn/completed") {
      setMessages((msgs) =>
        msgs.map((m) =>
          m.role === "thinking" && m.streaming
            ? { ...m, streaming: false, collapsed: true }
            : m,
        ),
      );
      {
        const turnId = params?.turn?.id ?? params?.turnId;
        const tokens =
          parseTokenUsage({
            tokenUsage: params?.turn?.tokenUsage ?? params?.tokenUsage,
            usage: params?.turn?.usage ?? params?.usage,
          }) ?? turnTraceRef.current?.tokens;
        bumpTrace((tr) => {
          const next: TurnTrace = {
            ...tr,
            turnId: turnId ? String(turnId) : tr.turnId,
            endedAt: Date.now(),
            tokens: tokens ?? tr.tokens,
            costCny: tokens ? estimateCostCny(tokens) : tr.costCny,
          };
          return pushTimeline(next, {
            kind: "turn_end",
            label: "回合完成",
            durationMs: (next.endedAt ?? Date.now()) - next.startedAt,
          });
        });
        upsertRecoveryChat(null);
      }
      if (turnPhaseRef.current === "planning") {
        finalizePlanningTurn();
        return;
      }
      if (
        turnPhaseRef.current === "reviewing" &&
        planRunRef.current?.phase === "reviewing"
      ) {
        void onReviewTurnCompleted(params);
        return;
      }
      if (
        turnPhaseRef.current === "executing" &&
        planRunRef.current?.phase === "running"
      ) {
        void onStepTurnCompleted(params);
        return;
      }
      if (
        turnPhaseRef.current === "verifying" &&
        planRunRef.current?.phase === "verifying"
      ) {
        void onVerifyTurnCompleted(params);
        return;
      }
      recoveryRef.current = onStreamRetryRecovered(recoveryRef.current);
      recoveryRef.current = onTurnIdle(recoveryRef.current);
      resumeCountRef.current = 0;
      setPhase("idle");
      setBusy(false);
      refreshThreads();
      return;
    }
    if (method === "thread/started") {
      const id = params?.thread?.id;
      // Isolated review threads are transient; never switch the coding thread
      // away from the active session because of one.
      if (id && id !== reviewThreadIdRef.current) setThreadId(String(id));
    }
    if (method === "thread/deleted") {
      const id = params?.threadId != null ? String(params.threadId) : "";
      if (id) {
        messageCache.current.delete(id);
        setThreads((prev) => prev.filter((t) => t.id !== id));
        if (threadIdRef.current === id) {
          setThreadId(null);
          saveLastThreadId(null);
          clearStreamState();
          setMessages([]);
          setDiffs([]);
          setBusy(false);
          setPhase("idle");
          syncPlanRun(null);
        }
      }
    }
    if (method === "error") {
      const message = String(params?.message ?? JSON.stringify(params));
      const willRetry = Boolean(params?.willRetry ?? params?.will_retry);
      const tid = threadIdRef.current;
      void (async () => {
        if (!tid) {
          setError(message);
          setBusy(false);
          setPhase("idle");
          return;
        }
        const { state, suggestion } = await evaluateHardFailure({
          state: recoveryRef.current,
          threadId: tid,
          cwd: cwdRef.current || null,
          error: {
            message,
            willRetry,
            codexErrorInfo: params?.codexErrorInfo ?? params?.codex_error_info,
          },
          userGoal: planRunRef.current?.userRequest,
        });
        recoveryRef.current = state;
        if (suggestion.action === "keepReconnecting") {
          recoveryRef.current = onStreamRetrySignal(recoveryRef.current, message);
          setBusy(true);
          setError(null);
          bumpTrace((tr) =>
            pushTimeline(tr, {
              kind: "stream_retry",
              label: "流重连",
              detail: message.slice(0, 80),
            }),
          );
          upsertRecoveryChat({
            grade: "reconnect",
            prompt: message,
            reportReasons: [message],
            auto: false,
          });
          appendLog(`stream retry (A): ${message}`);
          return;
        }
        // Hard fail — existing plan pause UX + recovery gate
        setError(message);
        const run = planRunRef.current;
        if (run?.phase === "running") {
          pausePlanRunOnError(message);
        } else if (run?.phase === "reviewing") {
          pauseOnReviewParse(run, message);
        } else if (run?.phase === "verifying") {
          const feedback = formatVerifyFeedbackForPrompt(
            run.verifyCommands ?? [],
            latestAssistantText(),
            message,
          );
          syncPlanRun({
            ...run,
            phase: "paused",
            verifyFeedback: feedback,
            errorMessage:
              (run.errorMessage ? `${run.errorMessage}\n\n` : "") +
              `验证回合失败: ${params?.message ?? "error"}`,
          });
          setPhase("step_paused");
        } else if (suggestion.action !== "autoResume") {
          setPhase("idle");
        }
        await applyRecoverySuggestion(suggestion, run?.userRequest);
      })();
    }
  }
  handleNotificationRef.current = handleNotification;

  function recordStepTurnFile(path: string) {
    const run = planRunRef.current;
    // Only attribute file paths to the implementation step, not the review turn.
    if (!run || run.phase !== "running") return;
    if (!path || path === "(turn diff)") return;
    if (run.turnFiles.includes(path)) return;
    const next = { ...run, turnFiles: [...run.turnFiles, path] };
    syncPlanRun(next);
  }

  function suggestionsForStep(
    plan: ExecutionPlan,
    stepIndex: number,
    filesChanged: string[],
  ): VerifySuggestion[] {
    const step = plan.steps[stepIndex];
    return buildVerifySuggestions(workspaceProbeRef.current, {
      filesChanged: [...filesChanged, ...plan.files],
      stepVerification: step?.verification,
      includeGit: true,
    });
  }

  function latestAssistantText(): string {
    const streamed = Array.from(streamMap.current.values()).filter((t) =>
      t.trim(),
    );
    return streamed[streamed.length - 1] ?? "";
  }

  function pausePlanRunOnError(message: string) {
    const run = planRunRef.current;
    if (!run) {
      setPhase("idle");
      return;
    }
    const step = run.plan.steps[run.currentIndex];
    const files = [...run.turnFiles];
    const result = buildStepResult({
      step,
      index: run.currentIndex,
      status: "failed",
      filesChanged: files,
      error: message,
      assistantText: latestAssistantText(),
    });
    const results = [...run.results];
    const existing = results.findIndex((r) => r.index === run.currentIndex);
    if (existing >= 0) results[existing] = result;
    else results.push(result);
    const rollbackSuggestion = buildRollbackSuggestion(files);
    const next: PlanRunState = {
      ...run,
      phase: "paused",
      pauseReason: "step_failed",
      results,
      turnFiles: [],
      pendingResult: undefined,
      lastReview: undefined,
      fixReview: null,
      errorMessage: message,
      rollbackSuggestion,
      verifySuggestions: suggestionsForStep(run.plan, run.currentIndex, files),
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "paused",
      planResults: results,
      planStepIndex: run.currentIndex,
      text: `步骤失败 ${run.currentIndex + 1}/${run.plan.steps.length}: ${step.title}`,
    });
    setPhase("step_paused");
    setBusy(false);
    appendLog(`step ${run.currentIndex + 1} failed: ${message}`);
  }

  function pauseOnReviewParse(run: PlanRunState, message: string) {
    const pending =
      run.pendingResult ??
      buildStepResult({
        step: run.plan.steps[run.currentIndex],
        index: run.currentIndex,
        status: "completed",
        filesChanged: [...run.turnFiles],
        assistantText: latestAssistantText(),
      });
    const review: StepReview = {
      ok: false,
      summary: message,
      issues: [],
      parseError: message,
    };
    const next: PlanRunState = {
      ...run,
      phase: "paused",
      pauseReason: "review_parse",
      pendingResult: pending,
      lastReview: review,
      turnFiles: [],
      errorMessage: `审查解析失败: ${message}`,
      rollbackSuggestion: buildRollbackSuggestion(pending.filesChanged),
      verifySuggestions: suggestionsForStep(
        run.plan,
        run.currentIndex,
        pending.filesChanged,
      ),
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "paused",
      planStepIndex: run.currentIndex,
      text: `审查异常 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    });
    setPhase("step_paused");
    setBusy(false);
    appendLog(`review parse/error: ${message}`);
  }

  function formatReviewPauseMessage(review: StepReview, reason: PauseReason): string {
    const hard = review.issues.filter((i) => i.severity === "hard");
    const soft = review.issues.filter((i) => i.severity === "soft");
    if (reason === "review_parse") {
      return `审查输出无法解析：${review.parseError ?? review.summary}。可点「继续」跳过审查，或「修复」重做本步。`;
    }
    if (reason === "review_hard") {
      const list = hard
        .map((i) => `• ${i.summary}${i.detail ? ` — ${i.detail}` : ""}`)
        .join("\n");
      return `审查未通过（硬问题 ${hard.length}）：${review.summary}\n${list}`;
    }
    const list = soft
      .map((i) => `• ${i.summary}${i.detail ? ` — ${i.detail}` : ""}`)
      .join("\n");
    return `审查软警告（${soft.length}）：${review.summary}\n${list}`;
  }

  async function advanceAfterReview(run: PlanRunState, reviewed: StepResult) {
    const results = [
      ...run.results.filter((r) => r.index !== run.currentIndex),
      reviewed,
    ];
    const nextIndex = run.currentIndex + 1;
    if (nextIndex >= run.plan.steps.length) {
      const next: PlanRunState = {
        ...run,
        phase: "done",
        results,
        turnFiles: [],
        currentIndex: run.currentIndex,
        pendingResult: undefined,
        lastReview: reviewed.review,
        fixReview: null,
        pauseReason: undefined,
        errorMessage: undefined,
        rollbackSuggestion: null,
        verifySuggestions: suggestionsForStep(
          run.plan,
          run.currentIndex,
          reviewed.filesChanged,
        ),
      };
      syncPlanRun(next);
      patchPlanMessage(run.planMsgId, {
        planStatus: "done",
        planResults: results,
        planStepIndex: run.currentIndex,
        text: `全部完成（${run.plan.steps.length} 步）· ${run.plan.summary}`,
      });
      setPhase("idle");
      setBusy(false);
      refreshThreads();
      return;
    }
    const next: PlanRunState = {
      ...run,
      phase: "running",
      results,
      currentIndex: nextIndex,
      turnFiles: [],
      pendingResult: undefined,
      lastReview: undefined,
      fixReview: null,
      pauseReason: undefined,
      errorMessage: undefined,
      rollbackSuggestion: null,
      verifyFeedback: null,
      verifyCommands: undefined,
      verifySuggestions: undefined,
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "executing",
      planResults: results,
      planStepIndex: nextIndex,
      text: `执行中 Step ${nextIndex + 1}/${run.plan.steps.length}`,
    });
    refreshThreads();
    await startStepTurn(next);
  }

  /** Create an isolated thread for the review turn so review history (prompt,
   *  reasoning, JSON dump) never pollutes the coding thread's server-side
   *  incremental context — P0 review finding. */
  async function startReviewThread(
    model: string,
    provider: string,
  ): Promise<string> {
    // Clean up any leftover isolated thread from a previous review (e.g. one
    // interrupted instead of completing).
    cleanupReviewThread();
    const result = await rpc<{
      thread?: { id?: string; sandbox?: unknown };
      sandbox?: unknown;
    }>("thread/start", {
      model,
      modelProvider: provider,
      cwd: cwdRef.current || null,
      approvalPolicy: "on-request",
      sandbox: DEFAULT_THREAD_SANDBOX,
    });
    const id = result?.thread?.id;
    if (!id) throw new Error("thread/start returned no id");
    reviewThreadIdRef.current = id;
    // The app-server broadcasts a thread/started notification for every new
    // thread; it may arrive before we recorded the review id above and flip
    // the coding thread ref. Restore it (no-op when the handler filtered it).
    const codingId = threadIdRef.current;
    if (codingId && codingId !== id) setThreadId(codingId);
    appendLog(`review thread/start → ${id.slice(0, 8)}… · ${model}`);
    return id;
  }

  /** Archive the isolated review thread (best effort) so it doesn't linger. */
  function cleanupReviewThread() {
    const id = reviewThreadIdRef.current;
    reviewThreadIdRef.current = null;
    if (!id) return;
    void rpc("thread/archive", { threadId: id }).catch((err) =>
      appendLog(`review thread cleanup failed: ${err}`),
    );
  }

  async function startReviewTurn(run: PlanRunState, stepResult: StepResult) {
    const step = run.plan.steps[run.currentIndex];
    const reviewing: PlanRunState = {
      ...run,
      phase: "reviewing",
      pendingResult: stepResult,
      turnFiles: [],
      fixReview: null,
      pauseReason: undefined,
      errorMessage: undefined,
      lastReview: undefined,
    };
    syncPlanRun(reviewing);
    patchPlanMessage(run.planMsgId, {
      planStatus: "reviewing",
      planStepIndex: run.currentIndex,
      text: `审查中 Step ${run.currentIndex + 1}/${run.plan.steps.length}: ${step.title}`,
    });
    setPhase("reviewing");
    setBusy(true);
    clearStreamState();
    try {
      // Follow the user's selected / Auto model rather than a hardcoded reviewer
      // model; a hardcoded ID breaks on providers that don't host it.
      const pick = pickWire(run.userRequest);
      const reviewModel = pick.modelId;
      const reviewThreadId = await startReviewThread(
        reviewModel,
        pick.provider,
      );
      await startAgentTurn({
        threadId: reviewThreadId,
        text: buildStepReviewPrompt({
          userRequest: run.userRequest,
          plan: run.plan,
          stepIndex: run.currentIndex,
          stepResult,
        }),
        model: reviewModel,
        note: `review step ${run.currentIndex + 1}/${run.plan.steps.length} "${step.title}" · ${reviewModel}`,
      });
      // Note: do not also call review/start here — a concurrent review turn's
      // turn/completed would race the JSON gate. Users can still run /review
      // manually after a pause or when idle.
    } catch (err) {
      cleanupReviewThread();
      pauseOnReviewParse(reviewing, String(err));
      setError(String(err));
    }
  }

  async function onReviewTurnCompleted(_params: any) {
    const run = planRunRef.current;
    if (!run || run.phase !== "reviewing" || !run.pendingResult) {
      cleanupReviewThread();
      setPhase("idle");
      setBusy(false);
      return;
    }
    const assistantText = latestAssistantText();
    const review = parseStepReview(assistantText);
    const reviewed = withStepReview(run.pendingResult, review);
    const decision = reviewGateDecision(review);
    appendLog(
      `review step ${run.currentIndex + 1}: ${decision}` +
        (review.issues.length ? ` (${review.issues.length} issues)` : ""),
    );

    // Drop the raw review JSON bubble from chat (keep plan card as source of truth).
    setMessages((msgs) => {
      let dropped = false;
      return [...msgs]
        .reverse()
        .filter((m) => {
          if (!dropped && m.role === "assistant") {
            dropped = true;
            return false;
          }
          return true;
        })
        .reverse();
    });

    if (decision === "pass") {
      const tid = threadIdRef.current;
      const step = run.plan.steps[run.currentIndex];
      if (tid && step) {
        void adapterMarkStepCompletedByReviewer({
          threadId: tid,
          instanceId: recoveryInstanceId.current,
          stepId: step.id,
          files: reviewed.filesChanged,
        }).catch((err) => appendLog(`task completed mark failed: ${err}`));
      }
      cleanupReviewThread();
      await advanceAfterReview(run, reviewed);
      return;
    }

    const pauseReason: PauseReason =
      decision === "hard"
        ? "review_hard"
        : decision === "soft"
          ? "review_soft"
          : "review_parse";
    const next: PlanRunState = {
      ...run,
      phase: "paused",
      pauseReason,
      pendingResult: reviewed,
      lastReview: review,
      turnFiles: [],
      errorMessage: formatReviewPauseMessage(review, pauseReason),
      rollbackSuggestion: buildRollbackSuggestion(reviewed.filesChanged),
      verifySuggestions: suggestionsForStep(
        run.plan,
        run.currentIndex,
        reviewed.filesChanged,
      ),
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "paused",
      planStepIndex: run.currentIndex,
      text:
        pauseReason === "review_soft"
          ? `审查警告 Step ${run.currentIndex + 1}/${run.plan.steps.length}`
          : `审查阻断 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    });
    cleanupReviewThread();
    setPhase("step_paused");
    setBusy(false);
    refreshThreads();
  }

  async function onStepTurnCompleted(params: any) {
    const run = planRunRef.current;
    if (!run || run.phase !== "running") {
      setPhase("idle");
      setBusy(false);
      return;
    }
    const turn = params?.turn ?? {};
    const statusRaw = String(turn.status ?? "completed").toLowerCase();
    const errorMsg =
      turn.error?.message ??
      turn.error?.additionalDetails ??
      (typeof turn.error === "string" ? turn.error : undefined);
    const files = [...run.turnFiles];
    const step = run.plan.steps[run.currentIndex];
    const assistantText = latestAssistantText();

    if (statusRaw === "failed" || statusRaw === "interrupted") {
      const result = buildStepResult({
        step,
        index: run.currentIndex,
        status: statusRaw === "interrupted" ? "interrupted" : "failed",
        filesChanged: files,
        error: errorMsg ?? `turn status: ${statusRaw}`,
        assistantText,
      });
      const results = [...run.results.filter((r) => r.index !== run.currentIndex), result];
      const rollbackSuggestion = buildRollbackSuggestion(files);
      const next: PlanRunState = {
        ...run,
        phase: "paused",
        pauseReason: "step_failed",
        results,
        turnFiles: [],
        pendingResult: undefined,
        lastReview: undefined,
        fixReview: null,
        errorMessage: result.error,
        rollbackSuggestion,
        verifySuggestions: suggestionsForStep(run.plan, run.currentIndex, files),
      };
      syncPlanRun(next);
      patchPlanMessage(run.planMsgId, {
        planStatus: "paused",
        planResults: results,
        planStepIndex: run.currentIndex,
        text: `步骤暂停 ${run.currentIndex + 1}/${run.plan.steps.length}: ${step.title}`,
      });
      setPhase("step_paused");
      setBusy(false);
      refreshThreads();
      appendLog(
        `step ${run.currentIndex + 1}/${run.plan.steps.length} ${statusRaw}`,
      );
      return;
    }

    const result = buildStepResult({
      step,
      index: run.currentIndex,
      status: "completed",
      filesChanged: files,
      assistantText,
    });
    appendLog(
      `step ${run.currentIndex + 1}/${run.plan.steps.length} completed` +
        (files.length ? ` (${files.length} files)` : "") +
        " → review",
    );
    refreshThreads();
    await startReviewTurn(run, result);
  }

  // Full reasoning for desktop agent turns (restored after stream-mitigation rollback).
  const thinkingThreadConfig = {
    model_reasoning_effort: "medium",
    model_reasoning_summary: "detailed",
    // Surface raw reasoning content deltas (item/reasoning/textDelta) in history.
    show_raw_agent_reasoning: true,
  };
  const turnReasoning = {
    effort: "medium" as const,
    summary: "detailed" as const,
  };

  /** Single wire path for turn/start so effort/summary/model are always logged. */
  function upsertRecoveryChat(gate: {
    grade: string;
    prompt: string;
    reportReasons: string[];
    auto?: boolean;
  } | null) {
    setMessages((msgs) => {
      const without = msgs.filter(
        (m) => m.id !== RECOVERY_MSG_ID && m.role !== "recovery",
      );
      if (!gate) return pinTailMessages(without);
      return pinTailMessages([
        ...without,
        {
          id: RECOVERY_MSG_ID,
          role: "recovery" as const,
          text: `恢复门控 · ${gate.grade}`,
          recoveryGate: gate,
        },
      ]);
    });
  }

  function upsertTraceChat(trace: TurnTrace | null) {
    if (!trace) return;
    setMessages((msgs) => {
      const without = msgs.filter(
        (m) => m.id !== TRACE_MSG_ID && m.role !== "trace",
      );
      return pinTailMessages([
        ...without,
        {
          id: TRACE_MSG_ID,
          role: "trace" as const,
          text: formatTraceSummary(trace),
          turnTrace: { ...trace, timeline: [...trace.timeline] },
          collapsed: true,
        },
      ]);
    });
  }

  function bumpTrace(mut: (t: TurnTrace) => TurnTrace) {
    const cur = turnTraceRef.current;
    if (!cur) return;
    const next = mut(cur);
    turnTraceRef.current = next;
    upsertTraceChat(next);
  }

  async function startAgentTurn(opts: {
    threadId: string;
    text: string;
    model: string;
    note?: string;
    images?: ImageAttachment[];
  }) {
    recoveryRef.current = onTurnStart(recoveryRef.current);
    setResumeGate(null);
    upsertRecoveryChat(null);
    toolStartAtRef.current.clear();
    const trace = createTurnTrace({
      threadId: opts.threadId,
      model: opts.model,
    });
    turnTraceRef.current = pushTimeline(trace, {
      kind: "phase",
      label: opts.note ?? "agent turn",
    });
    upsertTraceChat(turnTraceRef.current);
    void adapterOnSession({
      threadId: opts.threadId,
      cwd: cwdRef.current || null,
      instanceId: recoveryInstanceId.current,
    });
    const input = buildTurnInput(opts.text, opts.images);
    if (input.length === 0) {
      throw new Error("turn/start 需要文本或图片");
    }
    const params = {
      threadId: opts.threadId,
      input,
      model: opts.model,
      cwd: cwdRef.current || null,
      effort: turnReasoning.effort,
      summary: turnReasoning.summary,
    };
    appendLog(
      `turn/start → model=${params.model} effort=${params.effort} summary=${params.summary}` +
        (opts.note ? ` · ${opts.note}` : "") +
        (opts.images?.length ? ` · images=${opts.images.length}` : "") +
        ` · trace=${turnTraceRef.current.traceId}` +
        ` · runtime=${recoveryRef.current.turnState}`,
    );
    return rpc("turn/start", params);
  }

  async function applyRecoverySuggestion(
    suggestion: RecoverySuggestion,
    userGoal?: string,
  ) {
    if (suggestion.action === "keepReconnecting") {
      setBusy(true);
      upsertRecoveryChat({
        grade: "reconnect",
        prompt: `流重连中（${turnStateLabelZh("STREAM_RECONNECTING")}）— 不中断任务续跑`,
        reportReasons: [
          `流重连中（${turnStateLabelZh("STREAM_RECONNECTING")}）`,
        ],
        auto: false,
      });
      return;
    }
    if (suggestion.action === "processDead") {
      setBusy(false);
      setPhase("idle");
      setError(adapterProcessDeadMessage());
      upsertRecoveryChat({
        grade: "dangerous",
        prompt: suggestion.reason,
        reportReasons: [suggestion.reason],
        auto: false,
      });
      return;
    }
    if (suggestion.action === "stopNoResume") {
      setBusy(false);
      setError(`${suggestion.failureType}: ${suggestion.reason}`);
      upsertRecoveryChat(null);
      return;
    }
    const gate = {
      grade: suggestion.grade,
      prompt: suggestion.prompt,
      auto: suggestion.action === "autoResume",
      reportReasons:
        suggestion.action === "confirmResume" ||
        suggestion.action === "blockResume"
          ? suggestion.report.reasons
          : suggestion.action === "autoResume"
            ? [`自动续跑候选 · ${userGoal?.slice(0, 48) ?? ""}`]
            : [],
    };
    setResumeGate(gate);
    upsertRecoveryChat(gate);
    bumpTrace((t) =>
      pushTimeline(t, {
        kind: "phase",
        label: `恢复门控 ${suggestion.grade}`,
        detail: suggestion.action,
      }),
    );
    if (suggestion.action === "autoResume") {
      if (resumeCountRef.current >= 2) {
        const capped = {
          grade: "risky",
          prompt: suggestion.prompt,
          auto: false,
          reportReasons: ["自动续跑次数已达上限"],
        };
        setResumeGate(capped);
        upsertRecoveryChat(capped);
        setBusy(false);
        return;
      }
      void confirmRecoveryResume(suggestion.prompt);
    } else {
      setBusy(false);
    }
  }

  async function confirmRecoveryResume(prompt?: string) {
    const text = prompt ?? resumeGate?.prompt;
    const tid = threadIdRef.current;
    if (!text || !tid) return;
    if (resumeCountRef.current >= 2) {
      setError("自动/确认续跑次数已达上限");
      return;
    }
    resumeCountRef.current += 1;
    recoveryRef.current = acknowledgeResumeAccepted(recoveryRef.current);
    setResumeGate(null);
    upsertRecoveryChat(null);
    setMessages((msgs) =>
      pinTailMessages([
        ...msgs.filter((m) => m.role !== "recovery"),
        {
          id: uid("sys"),
          role: "system",
          text: `已确认续跑（#${resumeCountRef.current}）· 见下方最新轨迹`,
        },
      ]),
    );
    setBusy(true);
    setPhase("executing");
    try {
      const pick = pickWire(
        planRunRef.current?.userRequest || pendingUserRequestRef.current || "",
      );
      await startAgentTurn({
        threadId: tid,
        text,
        model: pick.modelId,
        note: "recovery-resume",
      });
    } catch (err) {
      setBusy(false);
      setPhase("idle");
      setError(String(err));
    }
  }

  function dismissRecoveryResume() {
    setResumeGate(null);
    upsertRecoveryChat(null);
    recoveryRef.current = onUserAbort(recoveryRef.current);
    resumeCountRef.current = 0;
  }

  async function ensureThread(): Promise<string> {
    const existing = threadIdRef.current;
    if (existing) return existing;
    const pick = pickWire(pendingUserRequestRef.current || inputRef.current || "");
    const result = await rpc<{
      thread?: { id?: string; sandbox?: unknown };
      sandbox?: unknown;
    }>("thread/start", {
      model: pick.modelId,
      modelProvider: pick.provider,
      cwd: cwdRef.current || null,
      approvalPolicy: "on-request",
      sandbox: DEFAULT_THREAD_SANDBOX,
      // ThreadStartParams has no effort/summary; seed via config.toml keys.
      config: thinkingThreadConfig,
    });
    const id = result?.thread?.id;
    if (!id) throw new Error("thread/start returned no id");
    appendLog(
      `thread/start → model=${pick.modelId} effort=medium summary=detailed config seeded`,
    );
    setThreadId(id);
    saveLastThreadId(id);
    await ensureWritableSandbox(
      id,
      result?.sandbox ?? result?.thread?.sandbox,
    );
    await refreshThreads();
    return id;
  }

  async function resumeThread(id: string) {
    if (id === threadIdRef.current) return;
    const prev = threadIdRef.current;
    if (prev) cacheMessages(prev, messages);
    setError(null);
    setEditingUserMsgId(null);
    setEditUserText("");
    try {
      // Show cached history immediately while resume loads from disk.
      const cached = messageCache.current.get(id);
      if (cached?.length) {
        setThreadId(id);
        saveLastThreadId(id);
        setMessages(cached);
        setDiffs([]);
        clearStreamState();
      }
      const result = await rpc<{
        thread?: ThreadLike;
        sandbox?: unknown;
        cwd?: string;
      }>("thread/resume", { threadId: id });
      const thread = result?.thread;
      let msgs = messagesFromTurns(thread?.turns);
      if (!msgs.length) {
        msgs = await loadThreadHistory(id);
      }
      // Prefer server history; keep cache if server returned empty (still loading).
      if (!msgs.length && cached?.length) msgs = cached;
      const sandbox = await ensureWritableSandbox(id, result?.sandbox);
      applyThreadHistory(id, msgs, {
        cwd: thread?.cwd ?? result?.cwd,
        sandbox,
        diffs: diffsFromTurns(thread?.turns),
      });
      appendLog(`resumed ${id.slice(0, 8)}… (${msgs.length} msgs)`);
    } catch (err) {
      setError(String(err));
    }
  }

  function openSessionCtxMenu(
    e: ReactMouseEvent,
    menu:
      | { kind: "list" }
      | { kind: "thread"; threadId: string; preview?: string | null },
  ) {
    e.preventDefault();
    e.stopPropagation();
    const pad = 8;
    const approxW = 160;
    const approxH = menu.kind === "thread" ? 44 : 44;
    const x = Math.min(e.clientX, window.innerWidth - approxW - pad);
    const y = Math.min(e.clientY, window.innerHeight - approxH - pad);
    if (menu.kind === "list") {
      setSessionCtxMenu({ kind: "list", x, y });
    } else {
      setSessionCtxMenu({
        kind: "thread",
        x,
        y,
        threadId: menu.threadId,
        preview: menu.preview,
      });
    }
  }

  async function startNewSession() {
    if (!ready) {
      setError("服务尚未就绪");
      return;
    }
    const prev = threadIdRef.current;
    if (prev) cacheMessages(prev, messages);
    setError(null);
    setEditingUserMsgId(null);
    setEditUserText("");
    setSessionCtxMenu(null);
    try {
      const pick = pickWire("");
      const result = await rpc<{
        thread?: { id?: string; sandbox?: unknown };
        sandbox?: unknown;
      }>("thread/start", {
        model: pick.modelId,
        modelProvider: pick.provider,
        cwd: cwdRef.current || null,
        approvalPolicy: "on-request",
        sandbox: DEFAULT_THREAD_SANDBOX,
        config: thinkingThreadConfig,
      });
      const id = result?.thread?.id;
      if (!id) throw new Error("thread/start returned no id");
      const sandbox = await ensureWritableSandbox(
        id,
        result?.sandbox ?? result?.thread?.sandbox,
      );
      const welcome: ChatMessage[] = cwdRef.current
        ? [
            {
              id: uid("sys"),
              role: "system",
              text: `工作区：${cwdRef.current} · ${sandboxLabelZh(sandbox)}`,
            },
          ]
        : [
            {
              id: uid("sys"),
              role: "system",
              text: sandboxLabelZh(sandbox),
            },
          ];
      applyThreadHistory(id, welcome, { sandbox });
      setBusy(false);
      setPhase("idle");
      syncPlanRun(null);
      await refreshThreads();
      appendLog(`started session ${id.slice(0, 8)}…`);
    } catch (err) {
      setError(`新建会话失败: ${err}`);
    }
  }

  async function confirmDeleteThread() {
    if (!pendingThreadDelete || deletingThread) return;
    const { threadId: id } = pendingThreadDelete;
    setDeletingThread(true);
    setError(null);
    try {
      await rpc("thread/delete", { threadId: id });
      messageCache.current.delete(id);
      const remaining = threads.filter((t) => t.id !== id);
      setThreads(remaining);
      if (threadIdRef.current === id) {
        setThreadId(null);
        saveLastThreadId(null);
        clearStreamState();
        setMessages([]);
        setDiffs([]);
        setBusy(false);
        setPhase("idle");
        syncPlanRun(null);
        const next = remaining[0];
        if (next) {
          await resumeThread(next.id);
        }
      }
      setPendingThreadDelete(null);
      appendLog(`deleted session ${id.slice(0, 8)}…`);
    } catch (err) {
      setError(`删除会话失败: ${err}`);
    } finally {
      setDeletingThread(false);
    }
  }

  function finalizePlanningTurn() {
    const planMsgId = activePlanMsgIdRef.current ?? uid("plan");
    const userRequest = pendingUserRequestRef.current;
    const streamedVals = Array.from(streamMap.current.values()).filter((t) =>
      t.trim(),
    );
    const thinkingVals = Array.from(thinkingMap.current.values()).filter((t) =>
      t.trim(),
    );
    // Prefer last non-empty assistant stream; fall back to thinking (JSON sometimes
    // lands inside think tags) and any assistant bubble still in the transcript.
    let assistantText =
      [...streamedVals].reverse().find((t) => t.trim()) ??
      [...thinkingVals].reverse().find((t) => t.includes("{")) ??
      "";

    setMessages((msgs) => {
      if (!assistantText.trim()) {
        const lastAssistant = [...msgs]
          .reverse()
          .find((m) => m.role === "assistant" && m.text.trim());
        assistantText = lastAssistant?.text ?? "";
      }
      if (!assistantText.trim()) {
        const lastThinking = [...msgs]
          .reverse()
          .find((m) => m.role === "thinking" && m.text.includes("{"));
        assistantText = lastThinking?.text ?? "";
      }
      assistantText = stripThinkTags(assistantText);
      const { plan, rawJson, error: parseErr } =
        parseExecutionPlan(assistantText);
      const status: PlanStatus = plan ? "draft" : "parse_error";
      const planCard: ChatMessage = {
        id: planMsgId,
        role: "plan",
        text: plan?.summary ?? (parseErr ?? "计划解析失败"),
        plan,
        planRaw: rawJson ?? assistantText,
        planStatus: status,
        planUserRequest: userRequest,
      };

      // Drop streaming placeholder plan + the planner's assistant JSON bubble.
      let droppedAssistant = false;
      const cleaned = [...msgs]
        .reverse()
        .filter((m) => {
          if (m.id === planMsgId) return false;
          if (!droppedAssistant && m.role === "assistant") {
            droppedAssistant = true;
            return false;
          }
          return true;
        })
        .reverse();

      return pinTailMessages([...cleaned, planCard]);
    });
    setPhase("idle");
    setBusy(false);
    activePlanMsgIdRef.current = null;
    refreshThreads();
    appendLog(
      `planning turn done → ${planMsgId.slice(0, 8)}… (${assistantText.length} chars)`,
    );
  }

  async function startPlanningTurn(
    userRequest: string,
    images: ImageAttachment[] = [],
  ) {
    const planMsgId = uid("plan");
    activePlanMsgIdRef.current = planMsgId;
    pendingUserRequestRef.current = userRequest;
    setPhase("planning");
    setMessages((m) =>
      pinTailMessages([
        ...m,
        {
          id: planMsgId,
          role: "plan",
          text: "正在规划…",
          planStatus: "streaming",
          planUserRequest: userRequest,
        },
      ]),
    );
    setBusy(true);
    clearStreamState();
    try {
      const id = await ensureThread();
      const pick = pickWire(userRequest);
      const plannerModel = isAutoModel(modelRef.current)
        ? pick.difficulty === "easy"
          ? pick.modelId
          : PLANNER_MODEL_ID
        : PLANNER_MODEL_ID;
      await startAgentTurn({
        threadId: id,
        text: buildPlanningPrompt(userRequest),
        model: plannerModel,
        images,
        note:
          `planning` +
          (isAutoModel(modelRef.current) ? `（${pick.reason}）` : "") +
          (images.length ? ` · ${images.length}img` : ""),
      });
    } catch (err) {
      setPhase("idle");
      activePlanMsgIdRef.current = null;
      setBusy(false);
      setError(String(err));
      setMessages((msgs) =>
        pinTailMessages(
          msgs.map((m) =>
            m.id === planMsgId
              ? {
                  ...m,
                  text: `规划失败: ${err}`,
                  planStatus: "parse_error",
                }
              : m,
          ),
        ),
      );
    }
  }

  async function startStepTurn(run: PlanRunState) {
    const step = run.plan.steps[run.currentIndex];
    if (!step) {
      setPhase("idle");
      setBusy(false);
      return;
    }
    setPhase("executing");
    setBusy(true);
    setDiffs([]);
    clearStreamState();
    const prior = run.results
      .filter((r) => r.index < run.currentIndex)
      .sort((a, b) => a.index - b.index);
    try {
      const id = await ensureThread();
      await startAgentTurn({
        threadId: id,
        text: buildStepExecutionPrompt(
          run.userRequest,
          run.plan,
          run.currentIndex,
          prior,
          run.fixReview,
          run.verifyFeedback,
        ),
        model: pickWire(run.userRequest).modelId,
        note:
          `step ${run.currentIndex + 1}/${run.plan.steps.length} "${step.title}"` +
          (run.fixReview ? " (fix from review)" : "") +
          (run.verifyFeedback ? " (with verify feedback)" : ""),
      });
    } catch (err) {
      pausePlanRunOnError(String(err));
      setError(String(err));
    }
  }

  async function askAgentVerify(commands?: string[]) {
    const run = planRunRef.current;
    if (!run || busy) return;
    if (run.phase !== "paused" && run.phase !== "done") return;
    const step = run.plan.steps[run.currentIndex];
    if (!step) return;
    const files =
      run.pendingResult?.filesChanged ??
      run.results.find((r) => r.index === run.currentIndex)?.filesChanged ??
      run.turnFiles;
    const suggestions =
      run.verifySuggestions ??
      suggestionsForStep(run.plan, run.currentIndex, files);
    let picked: string[] =
      commands && commands.length
        ? [...commands]
        : suggestions
            .filter(
              (s) =>
                s.category === "build" ||
                s.category === "test" ||
                s.category === "lint",
            )
            .slice(0, 3)
            .map((s) => s.command);
    if (!picked.length && suggestions.length) {
      picked = suggestions.slice(0, 2).map((s) => s.command);
    }
    const resumePhase: "paused" | "done" =
      run.phase === "done" ? "done" : "paused";
    const verifying: PlanRunState = {
      ...run,
      phase: "verifying",
      verifyCommands: picked,
      verifySuggestions: suggestions,
      verifyResumePhase: resumePhase,
    };
    syncPlanRun(verifying);
    patchPlanMessage(run.planMsgId, {
      planStatus: resumePhase === "done" ? "done" : "paused",
      text: `验证中 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    });
    setPhase("verifying");
    setBusy(true);
    clearStreamState();
    try {
      const id = await ensureThread();
      await startAgentTurn({
        threadId: id,
        text: buildVerifyTurnPrompt({
          userRequest: run.userRequest,
          planSummary: run.plan.summary,
          stepTitle: step.title,
          commands: picked,
          filesChanged: files,
          priorError: run.errorMessage,
        }),
        model: pickWire(run.userRequest).modelId,
        note: `verify step ${run.currentIndex + 1}: ${picked.join(" ; ") || "(auto)"}`,
      });
    } catch (err) {
      syncPlanRun({
        ...verifying,
        phase: resumePhase,
        errorMessage: `验证启动失败: ${err}`,
      });
      setPhase(resumePhase === "done" ? "idle" : "step_paused");
      setBusy(false);
      setError(String(err));
    }
  }

  async function onVerifyTurnCompleted(params: any) {
    const run = planRunRef.current;
    if (!run || run.phase !== "verifying") {
      setPhase("idle");
      setBusy(false);
      return;
    }
    const turn = params?.turn ?? {};
    const statusRaw = String(turn.status ?? "completed").toLowerCase();
    const errorMsg =
      turn.error?.message ??
      turn.error?.additionalDetails ??
      (typeof turn.error === "string" ? turn.error : undefined);
    const assistantText = latestAssistantText();
    const feedback = formatVerifyFeedbackForPrompt(
      run.verifyCommands ?? [],
      truncateText(assistantText, 1600),
      statusRaw === "failed" || statusRaw === "interrupted"
        ? (errorMsg ?? statusRaw)
        : undefined,
    );
    if (assistantText.trim()) {
      setMessages((msgs) => [
        ...msgs,
        {
          id: uid("v"),
          role: "assistant",
          text: `【验证】\n${assistantText.trim()}`,
        },
      ]);
    }
    const resume = run.verifyResumePhase ?? "paused";
    const next: PlanRunState = {
      ...run,
      phase: resume,
      verifyFeedback: feedback,
      errorMessage:
        resume === "done"
          ? undefined
          : [
              run.errorMessage,
              statusRaw === "failed" || statusRaw === "interrupted"
                ? `验证未通过（${statusRaw}）— 可用「修复 / 重试」并结合下方建议。`
                : "验证完成 — 查看上方【验证】消息；「修复 / 重试」会带上验证反馈。",
            ]
              .filter(Boolean)
              .join("\n\n"),
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: resume === "done" ? "done" : "paused",
      text:
        resume === "done"
          ? `全部完成 · 已验证 · ${run.plan.summary}`
          : `验证后暂停 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    });
    setPhase(resume === "done" ? "idle" : "step_paused");
    setBusy(false);
    refreshThreads();
    appendLog(`verify turn ${statusRaw}`);
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      appendLog(`${label} copied to clipboard`);
    } catch {
      setError(`复制失败。${label}: ${text}`);
    }
  }

  async function beginPlanExecution(
    planMsgId: string,
    userRequest: string,
    plan: ExecutionPlan,
  ) {
    const run: PlanRunState = {
      planMsgId,
      userRequest,
      plan,
      currentIndex: 0,
      phase: "running",
      results: [],
      turnFiles: [],
      fixReview: null,
    };
    syncPlanRun(run);
    patchPlanMessage(planMsgId, {
      planStatus: "executing",
      planResults: [],
      planStepIndex: 0,
      text: `执行中 Step 1/${plan.steps.length}`,
    });
    const tid = threadIdRef.current;
    if (tid) {
      resumeCountRef.current = 0;
      void adapterSeedPlanSteps({
        threadId: tid,
        instanceId: recoveryInstanceId.current,
        steps: plan.steps.map((s, index) => ({
          id: s.id,
          title: s.title,
          index,
          acceptanceCriteria:
            s.acceptance?.length
              ? s.acceptance
              : s.verification
                ? [s.verification]
                : [],
          risk: s.risk ?? "medium",
        })),
      });
    }
    await startStepTurn(run);
  }

  /** Shared path after a user message is already (or will be) in the list. */
  async function dispatchUserTurn(
    text: string,
    opts?: { skipAppendUser?: boolean; images?: ImageAttachment[] },
  ) {
    const images = opts?.images ?? [];
    if (text === "/review" || text.startsWith("/review ")) {
      await runReview(text, { skipAppendUser: opts?.skipAppendUser });
      return;
    }

    setDiffs([]);

    if (!opts?.skipAppendUser) {
      setMessages((m) => [
        ...m,
        {
          id: uid("u"),
          role: "user",
          text: text || formatAttachmentSummary(images),
          images: images.length ? images : undefined,
        },
      ]);
    }

    if (planThenExecute) {
      await startPlanningTurn(text, images);
      return;
    }

    setBusy(true);
    setPhase("executing");
    try {
      const id = await ensureThread();
      const pick = pickWire(text);
      await startAgentTurn({
        threadId: id,
        text: text || "请查看图片并给出说明",
        model: pick.modelId,
        images,
        note: isAutoModel(modelRef.current)
          ? `direct · Auto ${pick.reason}`
          : "direct",
      });
    } catch (err) {
      setPhase("idle");
      setBusy(false);
      setError(String(err));
    }
  }

  async function addImageFiles(files: File[]) {
    if (!files.length) return;
    try {
      const next: ImageAttachment[] = [];
      for (const f of files) {
        next.push(await attachmentFromFile(f));
      }
      setPendingImages((cur) => {
        const { list, truncated } = mergeAttachments(cur, next);
        if (truncated) {
          setError(`最多附带 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
        }
        return list;
      });
    } catch (err) {
      setError(String(err));
    }
  }

  async function pickComposerImages() {
    if (!ready || busy || planRunBlocksComposer) return;
    try {
      const picked = await invoke<
        Array<{ path: string; dataUrl: string; bytes: number }>
      >("pick_images");
      if (!picked?.length) return;
      const next = picked.map((p) => attachmentFromPicked(p));
      setPendingImages((cur) => {
        const { list, truncated } = mergeAttachments(cur, next);
        if (truncated) {
          setError(`最多附带 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
        }
        return list;
      });
    } catch (err) {
      setError(String(err));
    }
  }

  function removePendingImage(id: string) {
    setPendingImages((cur) => cur.filter((i) => i.id !== id));
  }

  /** Stop the running turn: interrupt app-server and abort any local plan run. */
  async function stopGeneration() {
    if (!busy) return;
    appendLog("user requested stop — interrupting turn");
    const tid = threadIdRef.current;
    const reviewTid = reviewThreadIdRef.current;
    setBusy(false);
    setPhase("idle");
    if (planRunRef.current) abortPlanRun();
    if (tid) {
      void rpc("turn/interrupt", { threadId: tid }).catch(() => undefined);
    }
    if (reviewTid) {
      void rpc("turn/interrupt", { threadId: reviewTid }).catch(() => undefined);
      cleanupReviewThread();
    }
  }

  function confirmRenameThread() {
    if (!pendingThreadRename) return;
    persistThreadName(pendingThreadRename.threadId, renameText);
    setThreadNames(loadThreadNames());
    setPendingThreadRename(null);
  }

  async function sendMessage(raw?: string) {
    const text = (raw ?? input).trim();
    const images = [...pendingImages];
    if ((!text && images.length === 0) || busy || planRunBlocksComposer) return;
    setEditingUserMsgId(null);
    setEditUserText("");
    setInput("");
    setPendingImages([]);
    setError(null);
    await dispatchUserTurn(text, { images });
  }

  function beginEditUserMessage(msgId: string, text: string) {
    if (busy || planRunBlocksComposer) return;
    setEditingUserMsgId(msgId);
    setEditUserText(text);
  }

  function cancelEditUserMessage() {
    setEditingUserMsgId(null);
    setEditUserText("");
  }

  async function confirmEditUserMessage() {
    const msgId = editingUserMsgId;
    const text = editUserText.trim();
    if (!msgId || busy || planRunBlocksComposer) return;

    const idx = messages.findIndex((m) => m.id === msgId && m.role === "user");
    if (idx < 0) {
      cancelEditUserMessage();
      return;
    }
    const images = messages[idx].images ?? [];
    if (!text && images.length === 0) return;

    const kept = messages.slice(0, idx + 1).map((m, i) =>
      i === idx
        ? {
            ...m,
            text: text || formatAttachmentSummary(images),
            images: images.length ? images : undefined,
          }
        : m,
    );
    const keptIds = new Set(kept.map((m) => m.id));

    if (planRunRef.current && !keptIds.has(planRunRef.current.planMsgId)) {
      syncPlanRun(null);
    }
    if (editingPlanId && !keptIds.has(editingPlanId)) {
      setEditingPlanId(null);
    }
    if (
      activePlanMsgIdRef.current &&
      !keptIds.has(activePlanMsgIdRef.current)
    ) {
      activePlanMsgIdRef.current = null;
    }

    setEditingUserMsgId(null);
    setEditUserText("");
    setError(null);
    setDiffs([]);
    setPhase("idle");
    clearStreamState();
    setMessages(kept);
    // Client UI truncates from this point; app-server has no edit-message RPC,
    // so the same thread may still retain older turns server-side.
    await dispatchUserTurn(text, { skipAppendUser: true, images });
  }

  function confirmPlan(planMsgId: string) {
    if (busy || planRunBlocksComposer) return;
    const card = messages.find((m) => m.id === planMsgId && m.role === "plan");
    if (!card) return;
    let plan = card.plan ?? null;
    if (editingPlanId === planMsgId) {
      const parsed = tryParseEditedPlan(editPlanText);
      if (!parsed.plan) {
        setError(parsed.error ?? "Invalid plan JSON");
        return;
      }
      plan = parsed.plan;
      setEditingPlanId(null);
    }
    if (!plan) {
      setError("Plan is not valid JSON — edit or retry");
      return;
    }
    const userRequest = card.planUserRequest ?? pendingUserRequestRef.current;
    setError(null);
    setMessages((msgs) =>
      pinTailMessages(
        msgs.map((m) =>
          m.id === planMsgId
            ? {
                ...m,
                plan,
                planRaw: planToEditableText(plan),
                planStatus: "executing" as PlanStatus,
                planResults: [],
                planStepIndex: 0,
                text: `执行中 Step 1/${plan.steps.length}`,
              }
            : m,
        ),
      ),
    );
    void beginPlanExecution(planMsgId, userRequest, plan);
  }

  function retryFailedStep() {
    const run = planRunRef.current;
    if (!run || run.phase !== "paused" || busy) return;
    setError(null);
    const next: PlanRunState = {
      ...run,
      phase: "running",
      turnFiles: [],
      errorMessage: undefined,
      rollbackSuggestion: null,
      pauseReason: undefined,
      pendingResult: undefined,
      lastReview: undefined,
      fixReview: null,
      results: run.results.filter((r) => r.index !== run.currentIndex),
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "executing",
      planResults: next.results,
      planStepIndex: run.currentIndex,
      text: `重试 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    });
    void startStepTurn(next);
  }

  /** Fix: re-run the current step with review issues injected into the prompt. */
  function fixFromReview() {
    const run = planRunRef.current;
    if (!run || run.phase !== "paused" || busy) return;
    if (
      run.pauseReason !== "review_hard" &&
      run.pauseReason !== "review_soft" &&
      run.pauseReason !== "review_parse"
    ) {
      return;
    }
    setError(null);
    const next: PlanRunState = {
      ...run,
      phase: "running",
      turnFiles: [],
      errorMessage: undefined,
      rollbackSuggestion: null,
      pauseReason: undefined,
      pendingResult: undefined,
      fixReview: run.lastReview ?? null,
      results: run.results.filter((r) => r.index !== run.currentIndex),
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "executing",
      planResults: next.results,
      planStepIndex: run.currentIndex,
      text: `修复 Step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    });
    void startStepTurn(next);
  }

  /** Soft warning / parse-error: accept and advance. */
  function continueAfterReview() {
    const run = planRunRef.current;
    if (!run || run.phase !== "paused" || busy) return;
    if (
      run.pauseReason !== "review_soft" &&
      run.pauseReason !== "review_parse"
    ) {
      return;
    }
    const pending = run.pendingResult;
    if (!pending) return;
    setError(null);
    void advanceAfterReview(run, pending);
  }

  /** Hard review: user overrides the gate and advances anyway. */
  function overrideReview() {
    const run = planRunRef.current;
    if (!run || run.phase !== "paused" || busy) return;
    if (run.pauseReason !== "review_hard" && run.pauseReason !== "review_parse") {
      return;
    }
    const pending = run.pendingResult;
    if (!pending) return;
    setError(null);
    appendLog(
      `review override step ${run.currentIndex + 1}/${run.plan.steps.length}`,
    );
    void advanceAfterReview(run, pending);
  }

  function skipFailedStep() {
    const run = planRunRef.current;
    if (!run || run.phase !== "paused" || busy) return;
    if (run.pauseReason && run.pauseReason !== "step_failed") return;
    const step = run.plan.steps[run.currentIndex];
    const skipped = buildStepResult({
      step,
      index: run.currentIndex,
      status: "skipped",
      filesChanged: [],
    });
    const results = [
      ...run.results.filter((r) => r.index !== run.currentIndex),
      skipped,
    ];
    const nextIndex = run.currentIndex + 1;
    setError(null);
    if (nextIndex >= run.plan.steps.length) {
      const next: PlanRunState = {
        ...run,
        phase: "done",
        results,
        turnFiles: [],
        pendingResult: undefined,
        lastReview: undefined,
        fixReview: null,
        pauseReason: undefined,
        errorMessage: undefined,
        rollbackSuggestion: null,
        verifySuggestions: suggestionsForStep(run.plan, run.currentIndex, []),
      };
      syncPlanRun(next);
      patchPlanMessage(run.planMsgId, {
        planStatus: "done",
        planResults: results,
        planStepIndex: run.currentIndex,
        text: `全部完成（含跳过）· ${run.plan.summary}`,
      });
      setPhase("idle");
      return;
    }
    const next: PlanRunState = {
      ...run,
      phase: "running",
      results,
      currentIndex: nextIndex,
      turnFiles: [],
      pendingResult: undefined,
      lastReview: undefined,
      fixReview: null,
      pauseReason: undefined,
      errorMessage: undefined,
      rollbackSuggestion: null,
    };
    syncPlanRun(next);
    patchPlanMessage(run.planMsgId, {
      planStatus: "executing",
      planResults: results,
      planStepIndex: nextIndex,
      text: `执行中 Step ${nextIndex + 1}/${run.plan.steps.length}`,
    });
    void startStepTurn(next);
  }

  async function replanFromPause() {
    const run = planRunRef.current;
    if (!run || busy) return;
    const userRequest = run.userRequest;
    const planMsgId = run.planMsgId;
    syncPlanRun({ ...run, phase: "aborted" });
    patchPlanMessage(planMsgId, {
      planStatus: "aborted",
      text: "已中止，重新规划…",
    });
    setPhase("idle");
    setBusy(false);
    setMessages((msgs) => msgs.filter((m) => m.id !== planMsgId));
    syncPlanRun(null);
    await startPlanningTurn(userRequest);
  }

  function abortPlanRun() {
    const run = planRunRef.current;
    if (!run) return;
    if (busy && run.phase === "running") {
      // Best-effort: mark aborted; active turn may still finish server-side.
      appendLog("abort requested while step running — marking aborted");
    }
    syncPlanRun({ ...run, phase: "aborted", errorMessage: undefined });
    patchPlanMessage(run.planMsgId, {
      planStatus: "aborted",
      planResults: run.results,
      text: "已中止分步执行",
    });
    setPhase("idle");
    setBusy(false);
    syncPlanRun(null);
  }

  async function copyRollbackSuggestion() {
    const cmd = planRunRef.current?.rollbackSuggestion;
    if (!cmd) return;
    await copyText(cmd, "rollback command");
  }

  function cancelPlan(planMsgId: string) {
    if (busy && turnPhaseRef.current === "planning") return;
    setEditingPlanId(null);
    setMessages((msgs) =>
      msgs.map((m) =>
        m.id === planMsgId
          ? { ...m, planStatus: "cancelled" as PlanStatus, text: "已取消规划" }
          : m,
      ),
    );
    setPhase("idle");
    pendingUserRequestRef.current = "";
  }

  function beginEditPlan(planMsgId: string) {
    const card = messages.find((m) => m.id === planMsgId && m.role === "plan");
    if (!card) return;
    setEditingPlanId(planMsgId);
    setEditPlanText(card.plan ? planToEditableText(card.plan) : card.planRaw ?? "");
  }

  async function retryPlan(planMsgId: string) {
    if (busy) return;
    const card = messages.find((m) => m.id === planMsgId && m.role === "plan");
    const userRequest = card?.planUserRequest ?? pendingUserRequestRef.current;
    if (!userRequest) {
      setError("No user request to re-plan");
      return;
    }
    setEditingPlanId(null);
    setMessages((msgs) => msgs.filter((m) => m.id !== planMsgId));
    await startPlanningTurn(userRequest);
  }

  async function runReview(
    text: string,
    opts?: { skipAppendUser?: boolean },
  ) {
    if (!opts?.skipAppendUser) {
      setMessages((m) => [...m, { id: uid("u"), role: "user", text }]);
    }
    setBusy(true);
    try {
      const id = await ensureThread();
      const custom = text.replace(/^\/review\s*/, "").trim();
      await rpc("review/start", {
        threadId: id,
        delivery: "inline",
        target: custom
          ? { type: "custom", instructions: custom }
          : { type: "uncommittedChanges" },
      });
    } catch (err) {
      setBusy(false);
      setError(String(err));
    }
  }

  async function decideApproval(decision: string) {
    if (!approval) return;
    const p = approval.params || {};
    const cmd = approval.method.includes("commandExecution")
      ? String(p.command ?? JSON.stringify(p))
      : String(p.command ?? p.reason ?? JSON.stringify(p));
    const danger = matchDangerousCommand(cmd);
    if (
      (decision === "accept" || decision === "acceptForSession") &&
      isHighDanger(danger) &&
      !dangerAck
    ) {
      setError("危险命令：请先勾选确认后再 Accept");
      return;
    }
    try {
      await invoke("rpc_respond", {
        id: approval.id,
        result: { decision },
      });
      setApproval(null);
      setDangerAck(false);
    } catch (err) {
      setError(String(err));
    }
  }

  async function applyWorkspace(path: string, startFreshThread = true) {
    const normalized = path.trim();
    if (!normalized) return;
    setCwd(normalized);
    setEditingUserMsgId(null);
    setEditUserText("");
    setMessages([
      {
        id: uid("sys"),
        role: "system",
        text: `工作区：${normalized}`,
      },
    ]);
    setDiffs([]);
    clearStreamState();
    syncPlanRun(null);
    setPhase("idle");
    setBusy(false);
    if (startFreshThread && ready) {
      const prev = threadIdRef.current;
      if (prev) cacheMessages(prev, messages);
      setThreadId(null);
      try {
        const pick = pickWire("");
        const result = await rpc<{
          thread?: { id?: string; sandbox?: unknown };
          sandbox?: unknown;
        }>("thread/start", {
          model: pick.modelId,
          modelProvider: pick.provider,
          cwd: normalized,
          approvalPolicy: "on-request",
          sandbox: DEFAULT_THREAD_SANDBOX,
          config: thinkingThreadConfig,
        });
        const id = result?.thread?.id;
        if (id) {
          setThreadId(id);
          saveLastThreadId(id);
          const sandbox = await ensureWritableSandbox(
            id,
            result?.sandbox ?? result?.thread?.sandbox,
          );
          cacheMessages(id, [
            {
              id: uid("sys"),
              role: "system",
              text: `工作区：${normalized} · ${sandboxLabelZh(sandbox)}`,
            },
          ]);
          setMessages([
            {
              id: uid("sys"),
              role: "system",
              text: `工作区：${normalized} · ${sandboxLabelZh(sandbox)}`,
            },
          ]);
        }
        await refreshThreads();
      } catch (err) {
        setError(String(err));
      }
    }
  }

  async function chooseFolder() {
    try {
      const path = await invoke<string | null>("pick_workspace");
      if (path) await applyWorkspace(path, true);
    } catch (err) {
      setError(`选择工作区失败: ${err}`);
    }
  }

  async function createNewProject() {
    const name = window.prompt("请输入工作区名称");
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("工作区名称不能为空");
      return;
    }
    try {
      const path = await invoke<string>("create_project", { name: trimmed });
      await applyWorkspace(path, true);
    } catch (err) {
      const msg = String(err);
      if (!msg.includes("已取消")) {
        setError(`新建工作区失败: ${msg}`);
      }
    }
  }

  const approvalSummary = useMemo(() => {
    if (!approval) return "";
    const p = approval.params || {};
    if (approval.method.includes("commandExecution")) {
      return String(p.command ?? JSON.stringify(p));
    }
    if (approval.method.includes("fileChange")) {
      return String(p.reason ?? JSON.stringify(p));
    }
    return JSON.stringify(p);
  }, [approval]);

  const approvalDanger = useMemo(
    () => matchDangerousCommand(approvalSummary),
    [approvalSummary],
  );
  const approvalHighDanger = isHighDanger(approvalDanger);

  const hasDashscopeKey = keyStatus.dashscope;

  return (
    <div
      ref={appRef}
      className="app mode-assist"
    >
      <header className="topbar">
        <div className="brand">Codex <span>（通义）</span></div>
        <div className="meta" />
        <div className="status">
          {ready && (
            <span
              className={`sandbox-chip${sandboxLabel.includes("只读") ? " is-ro" : " is-rw"}`}
              title="会话沙盒策略（coding 默认 workspace-write）"
            >
              {sandboxLabel}
            </span>
          )}
          {!ready && <span className="bad">离线</span>}
        </div>
      </header>

      {!cwd && ready && (
        <div className="banner warn">
          请先选择工作区，Agent 才能在对应目录读写与执行命令。
          <button type="button" className="linkish" onClick={chooseFolder}>
            选择文件夹
          </button>
        </div>
      )}
      {!hasDashscopeKey && (
        <div className="banner warn">
          未检测到 DASHSCOPE_API_KEY。请在环境变量中设置后重启。
        </div>
      )}
      {error && <div className="banner error">{error}</div>}
      {/* Recovery confirm / reconnect UI is rendered as the latest chat bubbles. */}
      {starting && <div className="banner">正在启动服务…</div>}

      <div className="main">
        <aside className="sidebar">
          <div className="side-head">
            <strong>会话</strong>
            <div className="side-head-actions">
              <button
                type="button"
                disabled={!ready}
                onClick={() => void startNewSession()}
              >
                新建会话
              </button>
              <button type="button" onClick={() => void createNewProject()}>
                新建工作区
              </button>
            </div>
          </div>
          <ul
            className="session-list"
            onContextMenu={(e) => {
              if ((e.target as HTMLElement).closest("li button")) return;
              openSessionCtxMenu(e, { kind: "list" });
            }}
          >
            {workspaceGroups.map((group) => (
              <li
                key={group.cwd || "__ungrouped__"}
                className="ws-group"
              >
                <div className="ws-head" title={group.cwd || "未分组工作区"}>
                  <span className="ws-name">{group.folderName}</span>
                  <span className="ws-count">{group.threads.length}</span>
                </div>
                <ul className="ws-threads">
                  {group.threads.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        className={t.id === threadId ? "active" : ""}
                        onClick={() => resumeThread(t.id)}
                        onContextMenu={(e) =>
                          openSessionCtxMenu(e, {
                            kind: "thread",
                            threadId: t.id,
                            preview: t.preview,
                          })
                        }
                      >
                        <div className="preview">
                          {threadNames[t.id] || t.preview || t.id}
                        </div>
                        <div className="sub">
                          {t.modelProvider || provider}
                          {t.updatedAt
                            ? ` · ${new Date(t.updatedAt * 1000).toLocaleString()}`
                            : ""}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
            {!threads.length && <li className="empty">暂无会话</li>}
          </ul>
        </aside>

        <section className="chat">
          <div className="messages" ref={listRef}>
            {messages.map((m) => {
              if (m.role === "thinking") {
                const live = Boolean(m.streaming);
                return (
                  <details
                    key={m.id}
                    className={`msg thinking ${live ? "streaming" : ""}`}
                    open={m.collapsed === false}
                  >
                    <summary>
                      {live ? "思考中…" : "思考过程"}
                      {m.text ? `（${m.text.length} 字）` : ""}
                    </summary>
                    <pre>
                      {m.text || (live ? "…" : "")}
                      {live ? "▍" : ""}
                    </pre>
                  </details>
                );
              }
              if (m.role === "recovery" && m.recoveryGate) {
                const gate = m.recoveryGate;
                const isReconnect = gate.grade === "reconnect";
                return (
                  <div
                    key={m.id}
                    className="msg recovery"
                    role="alertdialog"
                    aria-label="恢复确认"
                  >
                    <div className="role">{roleLabel("recovery")}</div>
                    <strong>
                      {isReconnect
                        ? "流重连中"
                        : `恢复门控 · ${gate.grade}`}
                    </strong>
                    {gate.reportReasons.length > 0 && (
                      <ul className="recovery-reasons">
                        {gate.reportReasons.slice(0, 8).map((r) => (
                          <li key={r}>{r}</li>
                        ))}
                      </ul>
                    )}
                    {!isReconnect && gate.prompt && (
                      <details className="recovery-prompt">
                        <summary>续跑上下文预览</summary>
                        <pre>{gate.prompt.slice(0, 1200)}</pre>
                      </details>
                    )}
                    <div className="recovery-gate-actions">
                      {isReconnect ? (
                        <button
                          type="button"
                          onClick={() => {
                            dismissRecoveryResume();
                            setBusy(false);
                            setPhase("idle");
                            void rpc("turn/interrupt", {
                              threadId: threadIdRef.current,
                            }).catch(() => undefined);
                            appendLog("user abort during STREAM_RECONNECTING");
                          }}
                        >
                          取消重连
                        </button>
                      ) : (
                        <>
                          {gate.grade !== "dangerous" && (
                            <button
                              type="button"
                              className="confirm"
                              onClick={() => void confirmRecoveryResume()}
                            >
                              确认续跑
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => dismissRecoveryResume()}
                          >
                            中止
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              }
              if (m.role === "trace" && m.turnTrace) {
                const tr = m.turnTrace;
                const elapsed =
                  (tr.endedAt ?? Date.now()) - tr.startedAt;
                return (
                  <details
                    key={m.id}
                    className="msg trace"
                    open={m.collapsed === false}
                  >
                    <summary>
                      执行轨迹 · {tr.traceId}
                      {" · "}
                      {formatDuration(elapsed)}
                      {tr.tokens
                        ? ` · ${tr.tokens.totalTokens} tok`
                        : ""}
                      {tr.costCny != null ? ` · ≈¥${tr.costCny}` : ""}
                    </summary>
                    <div className="trace-body">
                      <div className="trace-meta">
                        <div>
                          <span className="k">trace id</span>
                          <code
                            className="trace-id"
                            onClick={() =>
                              void navigator.clipboard
                                ?.writeText(tr.traceId)
                                .catch(() => undefined)
                            }
                            title="点击复制"
                          >
                            {tr.traceId}
                          </code>
                        </div>
                        {tr.turnId && (
                          <div>
                            <span className="k">turn</span>{" "}
                            <code>{tr.turnId.slice(0, 16)}…</code>
                          </div>
                        )}
                        {tr.model && (
                          <div>
                            <span className="k">model</span> {tr.model}
                          </div>
                        )}
                      </div>
                      {tr.tokens && (
                        <div className="trace-tokens">
                          <span className="k">tokens</span> in{" "}
                          {tr.tokens.inputTokens} / out {tr.tokens.outputTokens}
                          {tr.tokens.reasoningTokens
                            ? ` / reason ${tr.tokens.reasoningTokens}`
                            : ""}
                          {tr.tokens.cachedInputTokens
                            ? ` / cache ${tr.tokens.cachedInputTokens}`
                            : ""}
                          {" · total "}
                          {tr.tokens.totalTokens}
                          {tr.costCny != null
                            ? ` · 估算 ≈¥${tr.costCny}`
                            : ""}
                          <span className="trace-cost-note">
                            （估算，非账单）
                          </span>
                        </div>
                      )}
                      {tr.toolDurations.length > 0 && (
                        <div className="trace-tools">
                          <div className="k">tool 耗时</div>
                          <ul>
                            {tr.toolDurations.map((td) => (
                              <li key={`${td.callId}-${td.durationMs}`}>
                                {td.name}{" "}
                                <span className="dim">
                                  {formatDuration(td.durationMs)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      <div className="trace-timeline">
                        <div className="k">agent execution timeline</div>
                        <ol>
                          {tr.timeline.map((ev) => (
                            <li key={ev.id}>
                              <span className="t">
                                {new Date(ev.at).toLocaleTimeString()}
                              </span>{" "}
                              {ev.label}
                              {ev.durationMs != null
                                ? ` (${formatDuration(ev.durationMs)})`
                                : ""}
                              {ev.detail ? (
                                <span className="dim"> — {ev.detail}</span>
                              ) : null}
                            </li>
                          ))}
                        </ol>
                      </div>
                    </div>
                  </details>
                );
              }
              if (m.role === "plan") {
                const actionable =
                  m.planStatus === "draft" || m.planStatus === "parse_error";
                const editing = editingPlanId === m.id;
                const stepBusy =
                  m.planStatus === "executing" ||
                  m.planStatus === "reviewing" ||
                  m.planStatus === "paused" ||
                  m.planStatus === "done" ||
                  m.planStatus === "aborted";
                const results = m.planResults ?? [];
                const currentIdx =
                  m.planStepIndex ??
                  (planRun?.planMsgId === m.id ? planRun.currentIndex : 0);
                const totalSteps = m.plan?.steps.length ?? 0;
                const showStepProgress = stepBusy && m.plan != null;
                const pausedHere =
                  m.planStatus === "paused" && planRun?.planMsgId === m.id;
                const pauseReason = pausedHere ? planRun?.pauseReason : undefined;
                const isReviewPause =
                  pauseReason === "review_hard" ||
                  pauseReason === "review_soft" ||
                  pauseReason === "review_parse";
                return (
                  <div
                    key={m.id}
                    className={`msg plan plan-${m.planStatus ?? "draft"}`}
                  >
                    <div className="plan-head">
                      <div className="role">执行计划</div>
                      <span className="plan-status">
                        {m.planStatus === "streaming" && "规划中…"}
                        {m.planStatus === "draft" && "待确认"}
                        {m.planStatus === "parse_error" && "解析失败"}
                        {m.planStatus === "confirmed" && "已确认"}
                        {m.planStatus === "executing" &&
                          `执行中 第 ${currentIdx + 1}/${totalSteps} 步`}
                        {m.planStatus === "reviewing" &&
                          `审查中 第 ${currentIdx + 1}/${totalSteps} 步`}
                        {m.planStatus === "paused" &&
                          (isReviewPause
                            ? `审查暂停 第 ${currentIdx + 1}/${totalSteps} 步`
                            : `已暂停 第 ${currentIdx + 1}/${totalSteps} 步`)}
                        {m.planStatus === "done" && "已完成"}
                        {m.planStatus === "cancelled" && "已取消"}
                        {m.planStatus === "aborted" && "已中止"}
                      </span>
                    </div>
                    {m.planStatus === "streaming" ? (
                      <pre>正在用 {PLANNER_MODEL_ID} 生成计划…</pre>
                    ) : editing ? (
                      <textarea
                        className="plan-edit"
                        rows={14}
                        value={editPlanText}
                        onChange={(e) => setEditPlanText(e.target.value)}
                      />
                    ) : m.plan ? (
                      <div className="plan-body">
                        <p className="plan-summary">{m.plan.summary}</p>
                        {m.plan.files.length > 0 && !showStepProgress && (
                          <div className="plan-files">
                            <div className="plan-label">涉及文件</div>
                            <ul>
                              {m.plan.files.map((f) => (
                                <li key={f}>{f}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {showStepProgress ? (
                          <ol className="plan-steps plan-steps-progress">
                            {m.plan.steps.map((step, i) => {
                              const result = results.find((r) => r.index === i);
                              const isRunning =
                                m.planStatus === "executing" &&
                                i === currentIdx;
                              const isReviewing =
                                m.planStatus === "reviewing" &&
                                i === currentIdx;
                              const isPaused =
                                m.planStatus === "paused" && i === currentIdx;
                              const done =
                                result?.status === "completed" ||
                                result?.status === "skipped";
                              if (done && result) {
                                const rev = result.review;
                                return (
                                  <li key={step.id} className="plan-step-done">
                                    <details>
                                      <summary>
                                        <span className="step-mark">✓</span>
                                        {step.id}. {step.title}
                                        {result.filesChanged.length
                                          ? ` · ${result.filesChanged.length} 个文件`
                                          : ""}
                                        {result.status === "skipped"
                                          ? " · 已跳过"
                                          : ""}
                                        {rev
                                          ? rev.ok
                                            ? " · 审查通过"
                                            : " · 审查有问题"
                                          : ""}
                                      </summary>
                                      <div className="plan-step-desc">
                                        {result.outcome}
                                      </div>
                                      {result.filesChanged.length > 0 && (
                                        <div className="plan-step-meta">
                                          {result.filesChanged.join(", ")}
                                        </div>
                                      )}
                                      {rev ? (
                                        <div className="plan-step-meta">
                                          审查：{rev.summary}
                                          {rev.issues.length
                                            ? `\n${rev.issues
                                                .map(
                                                  (iss) =>
                                                    `[${severityLabel(iss.severity)}] ${iss.summary}`,
                                                )
                                                .join("\n")}`
                                            : ""}
                                        </div>
                                      ) : null}
                                    </details>
                                  </li>
                                );
                              }
                              return (
                                <li
                                  key={step.id}
                                  className={
                                    isRunning || isReviewing || isPaused
                                      ? "plan-step-active"
                                      : "plan-step-pending"
                                  }
                                >
                                  <strong>
                                    {isRunning
                                      ? "▶ "
                                      : isReviewing
                                        ? "◎ "
                                        : isPaused
                                          ? "! "
                                          : ""}
                                    {step.id}. {step.title}
                                    {isRunning
                                      ? `（执行中 ${i + 1}/${totalSteps}）`
                                      : isReviewing
                                        ? "（审查中）"
                                        : isPaused
                                          ? "（已暂停）"
                                          : ""}
                                  </strong>
                                  {step.description ? (
                                    <div className="plan-step-desc">
                                      {step.description}
                                    </div>
                                  ) : null}
                                  {(isRunning || isReviewing || isPaused) &&
                                    (step.expectedOutput ||
                                      step.verification) && (
                                      <div className="plan-step-meta">
                                        {step.expectedOutput ? (
                                          <div>预期：{step.expectedOutput}</div>
                                        ) : null}
                                        {step.verification ? (
                                          <div>验证：{step.verification}</div>
                                        ) : null}
                                      </div>
                                    )}
                                  {isPaused && result?.error ? (
                                    <div className="plan-step-meta warn-text">
                                      {result.error}
                                    </div>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ol>
                        ) : (
                          <ol className="plan-steps">
                            {m.plan.steps.map((step) => (
                              <li key={step.id}>
                                <strong>
                                  {step.id}. {step.title}
                                </strong>
                                {step.description ? (
                                  <div className="plan-step-desc">
                                    {step.description}
                                  </div>
                                ) : null}
                                {(step.expectedOutput || step.verification) && (
                                  <div className="plan-step-meta">
                                    {step.expectedOutput ? (
                                      <div>预期：{step.expectedOutput}</div>
                                    ) : null}
                                    {step.verification ? (
                                      <div>验证：{step.verification}</div>
                                    ) : null}
                                  </div>
                                )}
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    ) : (
                      <div className="plan-body">
                        <p className="plan-summary warn-text">
                          无法解析为计划 JSON。可编辑原文后确认，或重试。
                        </p>
                        <pre className="plan-raw">{m.planRaw || m.text}</pre>
                      </div>
                    )}
                    {actionable && (
                      <div className="plan-actions">
                        {editing ? null : (
                          <button
                            type="button"
                            onClick={() => beginEditPlan(m.id)}
                            disabled={busy || planRunBlocksComposer}
                          >
                            编辑
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void retryPlan(m.id)}
                          disabled={busy || planRunBlocksComposer}
                        >
                          重试
                        </button>
                        {m.planStatus === "parse_error" && !editing ? null : (
                          <button
                            type="button"
                            className="confirm"
                            onClick={() => confirmPlan(m.id)}
                            disabled={busy || planRunBlocksComposer}
                          >
                            {editing ? "保存并确认" : "确认"}
                          </button>
                        )}
                        <button
                          type="button"
                          className="danger"
                          onClick={() => cancelPlan(m.id)}
                          disabled={busy}
                        >
                          取消
                        </button>
                      </div>
                    )}
                    {pausedHere && (
                      <div className="plan-step-actions">
                        <pre className="plan-pause-msg warn-text">
                          {planRun?.errorMessage ??
                            "步骤失败或被中断。"}
                        </pre>
                        {planRun?.lastReview?.issues?.length ? (
                          <ul className="plan-review-issues">
                            {planRun.lastReview.issues.map((iss, idx) => (
                              <li
                                key={`${iss.severity}-${idx}`}
                                className={
                                  iss.severity === "hard"
                                    ? "issue-hard"
                                    : "issue-soft"
                                }
                              >
                                <strong>[{severityLabel(iss.severity)}]</strong>{" "}
                                {iss.summary}
                                {iss.detail ? (
                                  <div className="plan-step-meta">{iss.detail}</div>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {planRun?.rollbackSuggestion ? (
                          <p className="plan-rollback">
                            可选回滚命令（不会自动执行）：{" "}
                            <code>{planRun.rollbackSuggestion}</code>
                          </p>
                        ) : null}
                        {planRun?.verifySuggestions?.length ? (
                          <div className="verify-panel">
                            <div className="verify-panel-head">验证建议</div>
                            <p className="verify-hint">
                              复制命令自行执行，或让 Agent 通过 shell
                              跑一轮验证（仍需审批；不会自动
                              force-push / checkout）。
                            </p>
                            <ul className="verify-list">
                              {planRun.verifySuggestions.map((s) => (
                                <li key={s.id}>
                                  <span className="verify-cat">
                                    {verifyCategoryLabel(s.category)}
                                  </span>
                                  <code title={s.label}>{s.command}</code>
                                  <button
                                    type="button"
                                    className="linkish"
                                    onClick={() =>
                                      void copyText(s.command, s.label)
                                    }
                                  >
                                    复制
                                  </button>
                                </li>
                              ))}
                            </ul>
                            <div className="plan-actions">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void askAgentVerify()}
                              >
                                让 Agent 运行验证
                              </button>
                            </div>
                          </div>
                        ) : null}
                        <div className="plan-actions">
                          {isReviewPause ? (
                            <>
                              {(pauseReason === "review_hard" ||
                                pauseReason === "review_soft" ||
                                pauseReason === "review_parse") && (
                                <button type="button" onClick={fixFromReview}>
                                  修复
                                </button>
                              )}
                              {(pauseReason === "review_soft" ||
                                pauseReason === "review_parse") && (
                                <button
                                  type="button"
                                  onClick={continueAfterReview}
                                >
                                  继续
                                </button>
                              )}
                              {(pauseReason === "review_hard" ||
                                pauseReason === "review_parse") && (
                                <button type="button" onClick={overrideReview}>
                                  强制继续
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void replanFromPause()}
                              >
                                重新规划
                              </button>
                            </>
                          ) : (
                            <>
                              <button type="button" onClick={retryFailedStep}>
                                重试本步
                              </button>
                              <button type="button" onClick={skipFailedStep}>
                                跳过
                              </button>
                              <button
                                type="button"
                                onClick={() => void replanFromPause()}
                              >
                                重新规划
                              </button>
                            </>
                          )}
                          {planRun?.rollbackSuggestion ? (
                            <button
                              type="button"
                              onClick={() => void copyRollbackSuggestion()}
                            >
                              复制回滚命令
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="danger"
                            onClick={abortPlanRun}
                          >
                            中止
                          </button>
                        </div>
                      </div>
                    )}
                    {(m.planStatus === "executing" ||
                      m.planStatus === "reviewing") &&
                      planRun?.planMsgId === m.id && (
                        <div className="plan-actions">
                          <button
                            type="button"
                            className="danger"
                            onClick={abortPlanRun}
                          >
                            中止
                          </button>
                        </div>
                      )}
                    {m.planStatus === "done" &&
                      planRun?.planMsgId === m.id &&
                      planRun.verifySuggestions?.length ? (
                      <div className="verify-panel">
                        <div className="verify-panel-head">验证建议</div>
                        <p className="verify-hint">
                          计划已完成。可复制命令自检，或让 Agent 再跑一轮验证。
                        </p>
                        <ul className="verify-list">
                          {planRun.verifySuggestions.map((s) => (
                            <li key={s.id}>
                              <span className="verify-cat">
                                {verifyCategoryLabel(s.category)}
                              </span>
                              <code title={s.label}>{s.command}</code>
                              <button
                                type="button"
                                className="linkish"
                                onClick={() => void copyText(s.command, s.label)}
                              >
                                复制
                              </button>
                            </li>
                          ))}
                        </ul>
                        <div className="plan-actions">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void askAgentVerify()}
                          >
                            让 Agent 运行验证
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {planRun?.phase === "verifying" &&
                      planRun.planMsgId === m.id && (
                        <p className="verify-running">验证回合进行中…</p>
                      )}
                  </div>
                );
              }
              if (m.role === "user") {
                const editing = editingUserMsgId === m.id;
                const editBlocked = busy || planRunBlocksComposer;
                return (
                  <div
                    key={m.id}
                    className={`msg user${editing ? " editing" : ""}${
                      !editBlocked && !editing ? " editable" : ""
                    }`}
                    onClick={() => {
                      if (editBlocked || editing) return;
                      beginEditUserMessage(m.id, m.text);
                    }}
                    title={
                      editBlocked
                        ? busy
                          ? "运行中，无法编辑"
                          : "计划执行中，无法编辑"
                        : editing
                          ? undefined
                          : "点击编辑并重新发送"
                    }
                  >
                    <div className="role">
                      {editing ? "用户 · 编辑中" : "用户"}
                    </div>
                    {editing ? (
                      <>
                        {m.images && m.images.length > 0 && (
                          <div className="msg-images">
                            {m.images.map((img) => (
                              <img
                                key={img.id}
                                src={img.dataUrl}
                                alt={img.name}
                                title={img.name}
                              />
                            ))}
                          </div>
                        )}
                        <textarea
                          className="user-edit"
                          rows={Math.min(
                            12,
                            Math.max(1, editUserText.split("\n").length),
                          )}
                          value={editUserText}
                          onChange={(e) => setEditUserText(e.target.value)}
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              cancelEditUserMessage();
                            }
                            if (
                              e.key === "Enter" &&
                              (e.metaKey || e.ctrlKey)
                            ) {
                              e.preventDefault();
                              void confirmEditUserMessage();
                            }
                          }}
                          autoFocus
                        />
                        <div
                          className="user-edit-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="danger"
                            onClick={cancelEditUserMessage}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={
                              (!editUserText.trim() &&
                                !(m.images && m.images.length > 0)) ||
                              editBlocked
                            }
                            onClick={() => void confirmEditUserMessage()}
                          >
                            重新发送
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        {m.images && m.images.length > 0 && (
                          <div className="msg-images">
                            {m.images.map((img) => (
                              <img
                                key={img.id}
                                src={img.dataUrl}
                                alt={img.name}
                                title={img.name}
                              />
                            ))}
                          </div>
                        )}
                        {m.text ? <pre>{m.text}</pre> : null}
                      </>
                    )}
                  </div>
                );
              }
              return (
                <div key={m.id} className={`msg ${m.role}`}>
                  <div className="role">{roleLabel(m.role)}</div>
                  <pre>{m.text}{m.streaming ? "▍" : ""}</pre>
                </div>
              );
            })}
            {diffs.length > 0 && (
              <div className="diff-cards">
                <div className="diff-cards-label">
                  变更文件
                  <span className="diff-cards-count">{diffs.length}</span>
                </div>
                {diffs.map((d) => {
                  const rel = displayRelativePath(d.path, cwd);
                  const name = fileBasename(d.path);
                  const showRel = rel && rel !== name && rel !== d.path;
                  return (
                    <button
                      key={d.id}
                      type="button"
                      className={`diff-card status-${d.status}`}
                      title={`打开 ${d.path}`}
                      onClick={() =>
                        invoke("open_path", {
                          path: resolveOpenPath(d.path, cwd),
                        }).catch(() => undefined)
                      }
                    >
                      <div className="diff-card-main">
                        <span className="diff-card-name">{name}</span>
                        <span className="diff-card-stats">
                          {d.added > 0 && (
                            <span className="diff-add">+{d.added}</span>
                          )}
                          {d.removed > 0 && (
                            <span className="diff-del">−{d.removed}</span>
                          )}
                          {d.added === 0 && d.removed === 0 && (
                            <span className="diff-zero">±0</span>
                          )}
                        </span>
                      </div>
                      <div className="diff-card-meta">
                        <span className="diff-card-path" title={d.path}>
                          {showRel ? rel : d.path}
                        </span>
                        <span className={`diff-card-status status-${d.status}`}>
                          {statusLabelZh(d.status)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage();
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }}
            onDrop={(e) => {
              if (!e.dataTransfer.files?.length) return;
              e.preventDefault();
              void addImageFiles(
                Array.from(e.dataTransfer.files).filter(
                  (f) =>
                    f.type.startsWith("image/") ||
                    /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name),
                ),
              );
            }}
          >
            {pendingImages.length > 0 && (
              <div className="composer-attachments" aria-label="待发送图片">
                {pendingImages.map((img) => (
                  <div key={img.id} className="composer-attachment">
                    <img src={img.dataUrl} alt={img.name} title={img.name} />
                    <button
                      type="button"
                      className="composer-attachment-remove"
                      title="移除"
                      onClick={() => removePendingImage(img.id)}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={composerTextareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="输入消息…（可粘贴/拖入图片；/review 审查未提交改动）"
              rows={2}
              onPaste={(e) => {
                const items = e.clipboardData?.items;
                if (!items) return;
                const files: File[] = [];
                for (const item of Array.from(items)) {
                  if (item.kind === "file" && item.type.startsWith("image/")) {
                    const f = item.getAsFile();
                    if (f) files.push(f);
                  }
                }
                if (files.length) {
                  e.preventDefault();
                  void addImageFiles(files);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
              disabled={!ready || busy || planRunBlocksComposer}
            />
            <div className="composer-actions">
              <div className="composer-more" ref={moreRootRef}>
                <button
                  type="button"
                  className="composer-more-trigger"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  title="更多操作"
                  onClick={() => setMoreOpen((o) => !o)}
                >
                  更多
                </button>
                {moreOpen && (
                  <div className="composer-more-menu" role="menu">
                    <button
                      type="button"
                      className="composer-workspace"
                      title={cwd || "选择工作区"}
                      onClick={chooseFolder}
                    >
                      选择工作区
                    </button>
                    <button
                      type="button"
                      className="composer-attach"
                      title="上传图片（也可粘贴或拖入）"
                      disabled={
                        !ready ||
                        busy ||
                        planRunBlocksComposer ||
                        pendingImages.length >= MAX_IMAGE_ATTACHMENTS
                      }
                      onClick={() => void pickComposerImages()}
                    >
                      图片
                    </button>
                    <button
                      type="button"
                      className={`dictation${listening ? " listening" : ""}`}
                      title={
                        speechSupported
                          ? listening
                            ? "点击结束听写"
                            : "语音听写（中文优先）"
                          : "当前环境不支持听写"
                      }
                      disabled={
                        !speechSupported ||
                        !ready ||
                        busy ||
                        planRunBlocksComposer
                      }
                      onClick={toggleDictation}
                    >
                      {listening ? "听写中…" : "听写"}
                    </button>
                    <button
                      type="button"
                      className="assist-only"
                      disabled={!ready || busy || planRunBlocksComposer}
                      onClick={() => sendMessage("/review")}
                    >
                      代码审查
                    </button>
                    <button
                      type="button"
                      className="composer-settings-trigger"
                      aria-haspopup="dialog"
                      aria-expanded={settingsOpen}
                      title="审批偏好等设置"
                      onClick={() => {
                        setMoreOpen(false);
                        setSettingsOpen((o) => !o);
                      }}
                    >
                      设置
                    </button>
                  </div>
                )}
                {settingsOpen && (
                  <div
                    className="composer-settings-panel"
                    role="dialog"
                    aria-label="设置"
                  >
                    <div className="composer-settings-title">操作审批</div>
                    <p className="composer-settings-hint">
                      控制 AI 执行命令 / 改文件前是否需要你确认。高危命令始终会弹出确认。
                    </p>
                    <label className="composer-settings-option">
                      <input
                        type="radio"
                        name="approval-pref"
                        checked={approvalPref === "ask"}
                        onChange={() => {
                          setApprovalPref("ask");
                          saveApprovalPref("ask");
                        }}
                      />
                      <span>
                        <strong>每次询问</strong>
                        <span className="composer-settings-option-desc">
                          所有需要审批的操作都弹窗确认（当前默认）
                        </span>
                      </span>
                    </label>
                    <label className="composer-settings-option">
                      <input
                        type="radio"
                        name="approval-pref"
                        checked={approvalPref === "auto_safe"}
                        onChange={() => {
                          setApprovalPref("auto_safe");
                          saveApprovalPref("auto_safe");
                        }}
                      />
                      <span>
                        <strong>默认放行非高危</strong>
                        <span className="composer-settings-option-desc">
                          普通操作自动批准；rm -rf、curl|sh、force-push
                          等高危仍需手动确认
                        </span>
                      </span>
                    </label>
                  </div>
                )}
              </div>
              <label
                className="plan-toggle assist-only"
                title="先用规划模型生成计划，确认后分步执行"
              >
                <input
                  type="checkbox"
                  checked={planThenExecute}
                  onChange={(e) => setPlanThenExecute(e.target.checked)}
                  disabled={busy || planRunBlocksComposer}
                />
                规划后执行
              </label>
              <span className="composer-spacer" />
              <div className="assist-only-wrap">
                <ModelListPicker
                  model={model}
                  availableModels={models}
                  disabled={!ready || busy || planRunBlocksComposer}
                  autoHint={autoHint}
                  onSelect={(modelId, providerId) => {
                    setModel(modelId);
                    setProvider(providerId);
                    if (!isAutoModel(modelId)) setAutoHint(null);
                  }}
                />
              </div>
              <ContextCircle usage={contextUsage} />
              <button
                type="submit"
                className={busy ? "stop" : "primary"}
                title={busy ? "点击停止当前生成" : undefined}
                disabled={
                  !busy &&
                  (!ready ||
                    planRunBlocksComposer ||
                    (!input.trim() && pendingImages.length === 0))
                }
                onClick={(e) => {
                  if (busy) {
                    e.preventDefault();
                    void stopGeneration();
                  }
                }}
              >
                {busy ? (
                  "停止"
                ) : turnPhase === "step_paused" ? (
                  "已暂停"
                ) : (
                  planThenExecute ? "开始规划" : "发送"
                )}
              </button>
            </div>
          </form>
        </section>
      </div>

      {sessionCtxMenu && (
        <div
          ref={sessionCtxMenuRef}
          className="session-ctx-menu"
          style={{ left: sessionCtxMenu.x, top: sessionCtxMenu.y }}
          role="menu"
        >
          {sessionCtxMenu.kind === "list" ? (
            <button
              type="button"
              role="menuitem"
              disabled={!ready}
              onClick={() => void startNewSession()}
            >
              新建会话
            </button>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const currentName =
                    threadNames[sessionCtxMenu.threadId] ??
                    sessionCtxMenu.preview ??
                    "";
                  setPendingThreadRename({
                    threadId: sessionCtxMenu.threadId,
                    currentName,
                  });
                  setRenameText(currentName);
                  setSessionCtxMenu(null);
                }}
              >
                重命名
              </button>
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  setPendingThreadDelete({
                    threadId: sessionCtxMenu.threadId,
                    preview: sessionCtxMenu.preview,
                  });
                  setSessionCtxMenu(null);
                }}
              >
                删除
              </button>
            </>
          )}
        </div>
      )}

      {pendingThreadDelete && (
        <div className="modal">
          <div className="modal-card modal-danger">
            <h3>删除会话</h3>
            <p>
              确定删除该会话？此操作不可撤销。
            </p>
            <pre>
              {pendingThreadDelete.preview?.trim() ||
                pendingThreadDelete.threadId}
            </pre>
            <div className="modal-actions">
              <button
                type="button"
                disabled={deletingThread}
                onClick={() => setPendingThreadDelete(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="danger"
                disabled={deletingThread}
                onClick={() => void confirmDeleteThread()}
              >
                {deletingThread ? "删除中…" : "删除"}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingThreadRename && (
        <div className="modal">
          <div className="modal-card">
            <h3>重命名会话</h3>
            <input
              type="text"
              value={renameText}
              placeholder="会话名称（留空则恢复默认）"
              autoFocus
              onChange={(e) => setRenameText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  confirmRenameThread();
                } else if (e.key === "Escape") {
                  setPendingThreadRename(null);
                }
              }}
            />
            <div className="modal-actions">
              <button
                type="button"
                onClick={() => setPendingThreadRename(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="confirm"
                onClick={confirmRenameThread}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {approval && (
        <div className="modal">
          <div
            className={`modal-card${approvalHighDanger ? " modal-danger" : approvalDanger.length ? " modal-warn" : ""}`}
          >
            <h3>
              {approvalHighDanger
                ? "危险命令 — 请确认"
                : "需要审批"}
            </h3>
            <p className="mono">{approval.method}</p>
            {approvalDanger.length > 0 && (
              <div className="danger-banner">
                <strong>安全提示</strong>
                <ul>
                  {approvalDanger.map((d) => (
                    <li key={d.id}>
                      [{severityLabel(d.severity)}] {d.reason}
                    </li>
                  ))}
                </ul>
                <p>
                  Codex 使用 approvalPolicy: on-request。高危命令不会静默执行；
                  请确认工作区与命令范围后再批准。切勿批准未知的 curl|sh /
                  rm -rf / force-push。
                </p>
              </div>
            )}
            <pre>{approvalSummary}</pre>
            {approvalHighDanger && (
              <label className="danger-ack">
                <input
                  type="checkbox"
                  checked={dangerAck}
                  onChange={(e) => setDangerAck(e.target.checked)}
                />
                我已阅读风险，确认批准此命令
              </label>
            )}
            <div className="modal-actions">
              <button
                type="button"
                disabled={approvalHighDanger && !dangerAck}
                onClick={() => void decideApproval("accept")}
              >
                批准
              </button>
              <button
                type="button"
                disabled={approvalHighDanger && !dangerAck}
                onClick={() => void decideApproval("acceptForSession")}
              >
                本会话一律批准
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => void decideApproval("decline")}
              >
                拒绝
              </button>
            </div>
          </div>
        </div>
      )}

      <details className="logs">
        <summary>日志</summary>
        <pre>{logs.join("\n")}</pre>
      </details>
    </div>
  );
}
