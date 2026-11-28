import { type ChildProcess, spawn } from "node:child_process";
import { AGENT_ADAPTERS, type AgentName, resolveWorkingDir } from "./agents.js";
import { buildChildEnv } from "./config.js";

export type TaskStatus = "pending_approval" | "running" | "completed" | "failed" | "cancelled";

export interface TaskRecord {
  id: string;
  agent: AgentName;
  prompt: string;
  cwd: string;
  status: TaskStatus;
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
  claudePermissionMode: string;
  codexSandboxMode: string;
  requireApproval?: boolean;
  maxOutputChars?: number;
}

export interface DispatchInput {
  agent: AgentName;
  prompt: string;
  cwd?: string;
  sessionId?: string;
  bypassApproval?: boolean;
}

type TaskListener = (task: TaskRecord) => void;

export class TaskManager {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly updateListeners = new Set<TaskListener>();
  private readonly completeListeners = new Set<TaskListener>();
  private readonly options: Required<TaskManagerOptions>;
  private nextId = 1;

  constructor(options: TaskManagerOptions) {
    this.options = {
      ...options,
      requireApproval: options.requireApproval ?? false,
      maxOutputChars: options.maxOutputChars ?? 32_000,
    };
  }

  get requireApproval(): boolean {
    return this.options.requireApproval;
  }

  setRequireApproval(enabled: boolean): void {
    this.options.requireApproval = enabled;
  }

  onUpdate(listener: TaskListener): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  onComplete(listener: TaskListener): () => void {
    this.completeListeners.add(listener);
    return () => this.completeListeners.delete(listener);
  }

  dispatch(input: DispatchInput): TaskRecord {
    const id = `task-${this.nextId++}`;
    const cwd = resolveWorkingDir(this.options.workspaceDir, input.cwd);
    const needsApproval = this.options.requireApproval && !input.bypassApproval;

    const record: TaskRecord = {
      id,
      agent: input.agent,
      prompt: input.prompt,
      cwd,
      status: needsApproval ? "pending_approval" : "running",
      startedAt: Date.now(),
      sessionId: input.sessionId,
      output: "",
    };

    this.tasks.set(id, record);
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

    record.status = "running";
    record.startedAt = Date.now();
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
      cwd: previous.cwd,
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

    const child = this.processes.get(taskId);
    task.status = "cancelled";
    task.finishedAt = Date.now();
    task.summary = "Cancelled by user.";

    if (child) {
      this.processes.delete(taskId);
      child.kill("SIGTERM");
    }

    this.emitUpdate(task);
    this.emitComplete(task);
    return { ok: true, message: `Cancelled ${taskId}.` };
  }

  shutdown(): void {
    for (const [id, child] of this.processes.entries()) {
      child.kill("SIGTERM");
      this.processes.delete(id);
    }
  }

  private startProcess(record: TaskRecord): void {
    const adapter = AGENT_ADAPTERS[record.agent];
    const { command, args } = adapter.buildCommand({
      agent: record.agent,
      prompt: record.prompt,
      cwd: record.cwd,
      sessionId: record.sessionId,
      claudePermissionMode: this.options.claudePermissionMode,
      codexSandboxMode: this.options.codexSandboxMode,
    });

    let stdout = "";
    let stderr = "";

    const child = spawn(command, args, {
      cwd: record.cwd,
      env: buildChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.processes.set(record.id, child);

    const appendOutput = (chunk: string) => {
      const combined = record.output + chunk;
      record.output =
        combined.length > this.options.maxOutputChars
          ? combined.slice(-this.options.maxOutputChars)
          : combined;
      this.emitUpdate(record);
    };

    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stdout += text;
      appendOutput(text);
    });

    child.stderr?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stderr += text;
      appendOutput(text);
    });

    child.on("error", (err: Error) => {
      this.processes.delete(record.id);
      if (record.status !== "running") return;
      record.status = "failed";
      record.finishedAt = Date.now();
      record.error = err.message;
      record.summary = `Failed to start ${adapter.label}: ${err.message}`;
      this.emitUpdate(record);
      this.emitComplete(record);
    });

    child.on("close", (code: number | null) => {
      this.processes.delete(record.id);
      if (record.status !== "running") return;
      record.exitCode = code;
      record.finishedAt = Date.now();

      const parsed = adapter.parseOutput(stdout, stderr);
      if (parsed.sessionId) {
        record.sessionId = parsed.sessionId;
      }

      if (code === 0) {
        record.status = "completed";
        record.summary = parsed.summary;
      } else {
        record.status = "failed";
        record.error = stderr.trim() || `Exited with code ${code ?? "unknown"}`;
        record.summary = parsed.summary || record.error;
      }

      this.emitUpdate(record);
      this.emitComplete(record);
    });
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
