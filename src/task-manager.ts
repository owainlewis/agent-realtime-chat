import { type ChildProcess, spawn } from "node:child_process";
import { AGENT_ADAPTERS, type AgentName, resolveWorkingDir } from "./agents.js";
import { buildChildEnv } from "./config.js";

export type TaskStatus = "running" | "completed" | "failed" | "cancelled";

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
  maxOutputChars?: number;
}

export interface DispatchInput {
  agent: AgentName;
  prompt: string;
  cwd?: string;
  sessionId?: string;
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
      maxOutputChars: options.maxOutputChars ?? 32_000,
    };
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
    const adapter = AGENT_ADAPTERS[input.agent];
    const id = `task-${this.nextId++}`;
    const cwd = resolveWorkingDir(this.options.workspaceDir, input.cwd);

    const record: TaskRecord = {
      id,
      agent: input.agent,
      prompt: input.prompt,
      cwd,
      status: "running",
      startedAt: Date.now(),
      sessionId: input.sessionId,
      output: "",
    };

    this.tasks.set(id, record);
    this.emitUpdate(record);

    const { command, args } = adapter.buildCommand({
      agent: input.agent,
      prompt: input.prompt,
      cwd,
      sessionId: input.sessionId,
      claudePermissionMode: this.options.claudePermissionMode,
      codexSandboxMode: this.options.codexSandboxMode,
    });

    let stdout = "";
    let stderr = "";

    const child = spawn(command, args, {
      cwd,
      env: buildChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.processes.set(id, child);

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
      this.processes.delete(id);
      if (record.status !== "running") return;
      record.status = "failed";
      record.finishedAt = Date.now();
      record.error = err.message;
      record.summary = `Failed to start ${adapter.label}: ${err.message}`;
      this.emitUpdate(record);
      this.emitComplete(record);
    });

    child.on("close", (code: number | null) => {
      this.processes.delete(id);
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

    return { ...record };
  }

  followup(taskId: string, prompt: string): TaskRecord {
    const previous = this.tasks.get(taskId);
    if (!previous) {
      throw new Error(`Unknown task: ${taskId}`);
    }
    return this.dispatch({
      agent: previous.agent,
      prompt,
      cwd: previous.cwd,
      sessionId: previous.sessionId,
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
