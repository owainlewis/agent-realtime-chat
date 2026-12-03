import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { type AgentName, getAgentAdapter, isAgentName, resolveWorkingDir } from "./agents.js";
import { buildAgentEnv } from "./config.js";
import { isPathWithinRoots } from "./context.js";

export type TaskStatus = "pending_approval" | "running" | "completed" | "failed" | "cancelled";

export type TaskEffort = "fast" | "deep";

export interface TaskRecord {
  id: string;
  agent: AgentName;
  prompt: string;
  displayPrompt?: string;
  cwd: string;
  skill?: string;
  effort?: TaskEffort;
  status: TaskStatus;
  activity?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  sessionId?: string;
  summary?: string;
  output: string;
  error?: string;
}

export interface TaskManagerOptions {
  workspaceDir: string;
  allowedRoots?: string[];
  uiDir?: string;
  defaultAgent?: string;
  claudePermissionMode: string;
  claudeModel?: string;
  claudeAllowedTools?: string[];
  codexSandboxMode: string;
  agyMode?: string;
  requireApproval?: boolean;
  taskTimeoutMs?: number;
  maxConcurrentTasks?: number;
  maxOutputChars?: number;
  silentAudit?: boolean;
}

export interface DispatchInput {
  agent: AgentName;
  prompt: string;
  displayPrompt?: string;
  cwd?: string;
  skill?: string;
  effort?: TaskEffort;
  sessionId?: string;
  bypassApproval?: boolean;
}

type TaskListener = (task: TaskRecord) => void;

const MAX_STREAM_CAPTURE_CHARS = 256_000;
const SIGKILL_GRACE_MS = 5_000;

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

export class TaskManager {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly timeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly killTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly updateListeners = new Set<TaskListener>();
  private readonly completeListeners = new Set<TaskListener>();
  private readonly options: Required<TaskManagerOptions>;
  private nextId = 1;

  constructor(options: TaskManagerOptions) {
    this.options = {
      ...options,
      allowedRoots: options.allowedRoots ?? [options.workspaceDir],
      uiDir: options.uiDir ?? join(options.workspaceDir, ".ui"),
      defaultAgent:
        options.defaultAgent && isAgentName(options.defaultAgent) ? options.defaultAgent : "claude",
      claudeModel: options.claudeModel ?? "haiku",
      claudeAllowedTools: options.claudeAllowedTools ?? [],
      agyMode: options.agyMode ?? "",
      requireApproval: options.requireApproval ?? false,
      taskTimeoutMs: options.taskTimeoutMs ?? 600_000,
      maxConcurrentTasks: options.maxConcurrentTasks ?? 4,
      maxOutputChars: options.maxOutputChars ?? 32_000,
      silentAudit: options.silentAudit ?? false,
    };
  }

  get requireApproval(): boolean {
    return this.options.requireApproval;
  }

  setRequireApproval(enabled: boolean): void {
    this.options.requireApproval = enabled;
  }

  get defaultAgent(): string {
    return this.options.defaultAgent;
  }

  setDefaultAgent(agent: string): boolean {
    const normalized = agent.trim().toLowerCase();
    if (!isAgentName(normalized)) return false;
    this.options.defaultAgent = normalized;
    return true;
  }

  onUpdate(listener: TaskListener): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  onComplete(listener: TaskListener): () => void {
    this.completeListeners.add(listener);
    return () => this.completeListeners.delete(listener);
  }

  runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "running") count += 1;
    }
    return count;
  }

  dispatch(input: DispatchInput): TaskRecord {
    const adapter = getAgentAdapter(input.agent);
    if (!adapter) {
      throw new Error(`Unknown coding agent: ${input.agent}`);
    }

    const cwd = resolveWorkingDir(this.options.workspaceDir, input.cwd);
    if (!isPathWithinRoots(cwd, this.options.allowedRoots)) {
      throw new Error(`Target directory is outside allowed workspace roots: ${cwd}`);
    }

    const needsApproval = this.options.requireApproval && !input.bypassApproval;
    if (!needsApproval && this.runningCount() >= this.options.maxConcurrentTasks) {
      throw new Error(
        `Maximum concurrent tasks (${this.options.maxConcurrentTasks}) already running. Wait or cancel a running task.`,
      );
    }

    const id = `task-${this.nextId++}`;
    const record: TaskRecord = {
      id,
      agent: adapter.name,
      prompt: input.prompt,
      displayPrompt: input.displayPrompt,
      cwd,
      skill: input.skill,
      effort: input.effort ?? "fast",
      status: needsApproval ? "pending_approval" : "running",
      activity: needsApproval ? "Waiting for approval" : `Starting ${adapter.label}…`,
      startedAt: Date.now(),
      sessionId: input.sessionId,
      output: "",
    };

    this.tasks.set(id, record);
    this.audit(needsApproval ? "queued" : "started", record);
    this.emitUpdate(record);

    if (!needsApproval) {
      this.startProcess(record);
    }

    return { ...record };
  }

  approveTask(taskId: string): { ok: boolean; message: string; task?: TaskRecord } {
    const record = this.tasks.get(taskId);
    if (!record) {
      return { ok: false, message: `Task ${taskId} not found.` };
    }
    if (record.status !== "pending_approval") {
      return {
        ok: false,
        message: `Task ${taskId} is ${record.status}, not waiting for approval.`,
      };
    }
    if (this.runningCount() >= this.options.maxConcurrentTasks) {
      return {
        ok: false,
        message: `Maximum concurrent tasks (${this.options.maxConcurrentTasks}) already running.`,
      };
    }

    record.status = "running";
    record.activity = "Starting agent…";
    record.startedAt = Date.now();
    this.audit("approved", record);
    this.emitUpdate(record);
    this.startProcess(record);
    return { ok: true, message: `Approved and started ${taskId}.`, task: { ...record } };
  }

  rejectTask(taskId: string): { ok: boolean; message: string } {
    const record = this.tasks.get(taskId);
    if (!record) {
      return { ok: false, message: `Task ${taskId} not found.` };
    }
    if (record.status !== "pending_approval") {
      return { ok: false, message: `Task ${taskId} is already ${record.status}.` };
    }
    record.status = "cancelled";
    record.finishedAt = Date.now();
    record.summary = "Rejected before execution.";
    this.audit("rejected", record);
    this.emitUpdate(record);
    this.emitComplete(record);
    return { ok: true, message: `Rejected ${taskId}.` };
  }

  followup(taskId: string, prompt: string, bypassApproval = false): TaskRecord {
    const previous = this.tasks.get(taskId);
    if (!previous) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    return this.dispatch({
      agent: previous.agent,
      prompt,
      displayPrompt: prompt,
      cwd: previous.cwd,
      skill: previous.skill,
      effort: previous.effort,
      sessionId: previous.sessionId,
      bypassApproval,
    });
  }

  getTask(taskId: string): TaskRecord | undefined {
    const task = this.tasks.get(taskId);
    return task ? { ...task } : undefined;
  }

  listTasks(): TaskRecord[] {
    return Array.from(this.tasks.values())
      .map((t) => ({ ...t }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  cancelTask(taskId: string): { ok: boolean; message: string } {
    const task = this.tasks.get(taskId);
    if (!task) {
      return { ok: false, message: `Task ${taskId} not found.` };
    }
    if (task.status === "pending_approval") {
      return this.rejectTask(taskId);
    }
    if (task.status !== "running") {
      return { ok: false, message: `Task ${taskId} is already ${task.status}.` };
    }

    task.status = "cancelled";
    task.finishedAt = Date.now();
    task.summary = "Cancelled by user.";

    this.terminateChild(taskId);
    this.audit("cancelled", task);
    this.emitUpdate(task);
    this.emitComplete(task);
    return { ok: true, message: `Cancelled ${taskId}.` };
  }

  shutdown(): void {
    for (const id of Array.from(this.processes.keys())) {
      this.terminateChild(id, true);
    }
    for (const id of Array.from(this.timeoutTimers.keys())) {
      this.clearTimers(id);
    }
  }

  private terminateChild(taskId: string, immediate = false): void {
    this.clearTimers(taskId);
    const child = this.processes.get(taskId);
    if (!child) return;
    this.processes.delete(taskId);

    killProcessGroup(child, immediate ? "SIGKILL" : "SIGTERM");
    if (!immediate) {
      const killTimer = setTimeout(() => {
        this.killTimers.delete(taskId);
        killProcessGroup(child, "SIGKILL");
      }, SIGKILL_GRACE_MS);
      killTimer.unref();
      this.killTimers.set(taskId, killTimer);
    }
  }

  private clearTimers(taskId: string): void {
    const timeout = this.timeoutTimers.get(taskId);
    if (timeout) {
      clearTimeout(timeout);
      this.timeoutTimers.delete(taskId);
    }
    const killTimer = this.killTimers.get(taskId);
    if (killTimer) {
      clearTimeout(killTimer);
      this.killTimers.delete(taskId);
    }
  }

  private startProcess(record: TaskRecord): void {
    const adapter = getAgentAdapter(record.agent);
    if (!adapter) return;

    const { command, args } = adapter.buildCommand({
      agent: record.agent,
      prompt: record.prompt,
      cwd: record.cwd,
      uiDir: this.options.uiDir,
      sessionId: record.sessionId,
      claudePermissionMode: this.options.claudePermissionMode,
      claudeModel: record.effort === "deep" ? undefined : this.options.claudeModel,
      claudeAllowedTools: this.options.claudeAllowedTools,
      codexSandboxMode: this.options.codexSandboxMode,
      agyMode: this.options.agyMode,
    });

    let stdout = "";
    let stderr = "";
    let lineRemainder = "";

    const child = spawn(command, args, {
      cwd: record.cwd,
      env: buildAgentEnv(adapter.envAllowlist),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      shell: false,
    });

    this.processes.set(record.id, child);

    const timeoutTimer = setTimeout(() => {
      if (record.status !== "running") return;
      record.status = "failed";
      record.activity = undefined;
      record.finishedAt = Date.now();
      record.error = `Task timed out after ${Math.round(this.options.taskTimeoutMs / 1000)}s.`;
      record.summary = record.error;
      this.terminateChild(record.id);
      this.audit("timed_out", record);
      this.emitUpdate(record);
      this.emitComplete(record);
    }, this.options.taskTimeoutMs);
    timeoutTimer.unref();
    this.timeoutTimers.set(record.id, timeoutTimer);

    const appendOutput = (chunk: string) => {
      const combined = record.output + chunk;
      record.output =
        combined.length > this.options.maxOutputChars
          ? combined.slice(-this.options.maxOutputChars)
          : combined;
      this.emitUpdate(record);
    };

    const appendCapped = (current: string, chunk: string): string => {
      const combined = current + chunk;
      return combined.length > MAX_STREAM_CAPTURE_CHARS
        ? combined.slice(-MAX_STREAM_CAPTURE_CHARS)
        : combined;
    };

    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stdout = appendCapped(stdout, text);
      if (adapter.parseStreamLine) {
        const combined = lineRemainder + text;
        const lines = combined.split(/\r?\n/);
        lineRemainder = lines.pop() ?? "";
        for (const line of lines) {
          const activity = adapter.parseStreamLine(line.trim());
          if (activity) {
            record.activity = activity;
          }
        }
      }
      appendOutput(text);
    });

    child.stderr?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stderr = appendCapped(stderr, text);
      appendOutput(text);
    });

    child.on("error", (err: Error) => {
      this.clearTimers(record.id);
      this.processes.delete(record.id);
      if (record.status !== "running") return;
      record.status = "failed";
      record.activity = undefined;
      record.finishedAt = Date.now();
      record.error = err.message;
      record.summary = `Failed to start ${adapter.label}: ${err.message}`;
      this.audit("failed", record);
      this.emitUpdate(record);
      this.emitComplete(record);
    });

    child.on("close", (code: number | null) => {
      this.clearTimers(record.id);
      this.processes.delete(record.id);
      if (record.status !== "running") return;
      record.exitCode = code;
      record.activity = undefined;
      record.finishedAt = Date.now();

      const parsed = adapter.parseOutput(stdout, stderr);
      if (parsed.sessionId) {
        record.sessionId = parsed.sessionId;
      }

      if (code === 0 && !parsed.permissionDenied) {
        record.status = "completed";
        record.summary = parsed.summary;
        this.audit("completed", record);
      } else {
        record.status = "failed";
        record.error =
          (parsed.permissionDenied ? parsed.summary : "") ||
          stderr.trim() ||
          `Exited with code ${code ?? "unknown"}`;
        record.summary = parsed.summary || record.error;
        this.audit("failed", record);
      }

      this.emitUpdate(record);
      this.emitComplete(record);
    });
  }

  private audit(event: string, task: TaskRecord): void {
    if (this.options.silentAudit) return;
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: `task.${event}`,
        id: task.id,
        agent: task.agent,
        cwd: task.cwd,
        skill: task.skill,
        status: task.status,
        exitCode: task.exitCode,
      }),
    );
  }

  private emitUpdate(task: TaskRecord): void {
    const snapshot = { ...task };
    for (const listener of this.updateListeners) {
      listener(snapshot);
    }
  }

  private emitComplete(task: TaskRecord): void {
    const snapshot = { ...task };
    for (const listener of this.completeListeners) {
      listener(snapshot);
    }
  }
}
