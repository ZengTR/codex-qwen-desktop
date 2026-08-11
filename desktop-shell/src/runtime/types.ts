export type AgentType =
  | "planner"
  | "orchestrator"
  | "coder"
  | "reviewer"
  | "validator"
  | "userGate";

export type TaskRisk = "low" | "medium" | "high";

export type TaskProgressStatus = "started" | "partial" | "completed";

export type DirtyGrade = "safe" | "risky" | "dangerous";

export type ToolExecutionCheckpoint = {
  id: string;
  agentType: AgentType | string;
  instanceId: string;
  threadId: string;
  turnId?: string;
  at: string;
  kind: "beforeTool" | "afterTool";
  tool: { name: string; callId: string };
  intent?: { files?: string[]; summary?: string };
  result?: {
    ok: boolean;
    exitCode?: number;
    patchApplied?: "full" | "none" | "unknown";
    touchedPaths?: string[];
  };
  workspaceSnapshot?: {
    beforeHash: string;
    afterHash?: string;
    gitHead?: string;
  };
};

export type TaskProgressCheckpoint = {
  id: string;
  agentType: AgentType | string;
  instanceId: string;
  threadId: string;
  stepId: string;
  stepIndex?: number;
  title?: string;
  status: TaskProgressStatus;
  at: string;
  acceptanceCriteria: string[];
  risk: TaskRisk;
  evidence: {
    files: string[];
    tests?: string[];
    toolCheckpointIds?: string[];
  };
};

export type JournalEvent = {
  id: string;
  source: string;
  seq?: number;
  agentType: string;
  instanceId: string;
  threadId: string;
  timestamp: string;
  type: string;
  payload?: Record<string, unknown>;
};

export type ResumeContext = {
  currentStep: {
    stepId: string;
    title?: string;
    status: string;
    risk: string;
  };
  confirmedFacts: string[];
  unknowns: string[];
  nextAction: string;
  acceptanceCriteria: string[];
};

export type ReconcileReport = {
  grade: DirtyGrade;
  reasons: string[];
  openToolCalls: string[];
  taskStatus?: TaskProgressStatus;
  risk?: TaskRisk;
  fsSummary: string;
  hashAnomalies: string[];
};

export type SessionMeta = {
  originalThreadId: string;
  createdAt: string;
  cwd?: string | null;
};

export type ToolStateFile = {
  checkpoints: ToolExecutionCheckpoint[];
  openCallIds: string[];
};

export type TaskStateFile = {
  steps: TaskProgressCheckpoint[];
  currentStepId?: string | null;
};

export type WorkspaceSnapshotFile = {
  at: string;
  hash: string;
  gitHead?: string | null;
  dirtyPaths?: string[];
};
