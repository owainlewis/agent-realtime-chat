import {
  Behavior,
  type FunctionDeclaration,
  FunctionResponseScheduling,
  GoogleGenAI,
  type LiveServerMessage,
  Modality,
  type Session,
  Type,
} from "@google/genai";
import { AGENT_ADAPTERS, isAgentName } from "./agents.js";
import type { TaskManager, TaskRecord } from "./task-manager.js";

export interface LiveBridgeConfig {
  apiKey: string;
  model: string;
  voiceName: string;
  workspaceDir: string;
}

export interface LiveBridgeCallbacks {
  onAudio: (base64Pcm24k: string) => void;
  onInterrupted: () => void;
  onTurnComplete: () => void;
  onTranscript: (role: "user" | "assistant", text: string) => void;
  onStatus: (status: "connecting" | "connected" | "disconnected") => void;
  onError: (message: string) => void;
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "dispatch_agent",
    description:
      "Start a coding agent asynchronously in the background. Use this whenever the user asks to inspect code, fix a bug, write code, run tests, or review a repository. Runs non-blocking so you can keep talking while it works.",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        agent: {
          type: Type.STRING,
          description:
            "Which coding agent to run: 'claude' (Claude Code, default), 'codex' (OpenAI Codex), 'pi' (Pi agent), or 'mock' (test agent).",
          enum: ["claude", "codex", "pi", "mock"],
        },
        prompt: {
          type: Type.STRING,
          description: "Clear, self-contained task instructions for the coding agent.",
        },
        repo: {
          type: Type.STRING,
          description:
            "Optional directory path or subfolder relative to the default workspace where the agent should run.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "followup_agent",
    description:
      "Send a follow-up instruction to a previously started coding task, resuming its agent session when supported. Runs non-blocking.",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        task_id: {
          type: Type.STRING,
          description: "The short task ID returned earlier, such as 'task-1'.",
        },
        prompt: {
          type: Type.STRING,
          description: "The follow-up instruction for the agent.",
        },
      },
      required: ["task_id", "prompt"],
    },
  },
  {
    name: "list_tasks",
    description: "List all dispatched coding tasks, their agent, status, and short summaries.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "get_task_output",
    description: "Read the latest output and summary for a specific coding task.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        task_id: {
          type: Type.STRING,
          description: "The task ID to inspect, such as 'task-1'.",
        },
      },
      required: ["task_id"],
    },
  },
  {
    name: "cancel_task",
    description: "Stop a currently running coding agent task.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        task_id: {
          type: Type.STRING,
          description: "The running task ID to cancel, such as 'task-1'.",
        },
      },
      required: ["task_id"],
    },
  },
];

function buildSystemInstruction(workspaceDir: string): string {
  const agentList = Object.values(AGENT_ADAPTERS)
    .map((a) => `${a.name} (${a.label})`)
    .join(", ");

  return [
    "You are a calm, concise real-time voice coordinator for software engineering.",
    "You do not write code directly. Instead, you converse naturally with the user and dispatch coding tasks to background CLI agents.",
    `Available agents: ${agentList}. Default workspace: ${workspaceDir}.`,
    "Rules for speaking:",
    "- Keep spoken replies short (1 to 3 plain sentences). No markdown, bullet points, or long file paths.",
    "- When the user asks to code, debug, review, or inspect a repo, call dispatch_agent right away. Default to 'claude' unless the user names another agent.",
    "- Because dispatch_agent and followup_agent are non-blocking, immediately confirm what you started in one short sentence and stay ready to talk or be interrupted.",
    "- When a background task finishes, give a brief spoken summary of the result, any failures, and ask if they want a follow-up.",
    "- Always refer to tasks by their short ID (like 'task 1') so the user can check or cancel them easily by voice.",
  ].join("\n");
}

interface PendingToolCall {
  callId: string;
  name: string;
}

export class GeminiLiveBridge {
  private session: Session | null = null;
  private readonly pendingToolCalls = new Map<string, PendingToolCall>();
  private unsubscribeComplete: (() => void) | null = null;
  private closed = false;

  constructor(
    private readonly config: LiveBridgeConfig,
    private readonly taskManager: TaskManager,
    private readonly callbacks: LiveBridgeCallbacks,
  ) {}

  async connect(): Promise<void> {
    if (!this.config.apiKey) {
      throw new Error("GEMINI_API_KEY is not set. Add it to .env or your environment.");
    }

    this.callbacks.onStatus("connecting");
    this.unsubscribeComplete = this.taskManager.onComplete((task) => {
      void this.handleTaskCompleted(task);
    });

    const ai = new GoogleGenAI({
      apiKey: this.config.apiKey,
      httpOptions: { apiVersion: "v1beta" },
    });

    this.session = await ai.live.connect({
      model: this.config.model,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: this.config.voiceName,
            },
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [{ text: buildSystemInstruction(this.config.workspaceDir) }],
        },
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      },
      callbacks: {
        onopen: () => {
          if (!this.closed) {
            this.callbacks.onStatus("connected");
          }
        },
        onmessage: (message: LiveServerMessage) => {
          void this.handleServerMessage(message);
        },
        onerror: (event) => {
          this.callbacks.onError(event.message || "Gemini Live WebSocket error");
        },
        onclose: (event) => {
          if (!this.closed) {
            this.callbacks.onStatus("disconnected");
            if (event.reason) {
              this.callbacks.onError(`Gemini Live closed: ${event.reason}`);
            }
          }
        },
      },
    });
  }

  sendAudio(base64Pcm16k: string): void {
    if (!this.session || this.closed) return;
    this.session.sendRealtimeInput({
      audio: {
        data: base64Pcm16k,
        mimeType: "audio/pcm;rate=16000",
      },
    });
  }

  sendText(text: string): void {
    if (!this.session || this.closed) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.callbacks.onTranscript("user", trimmed);
    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text: trimmed }] }],
      turnComplete: true,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeComplete?.();
    this.unsubscribeComplete = null;
    this.pendingToolCalls.clear();
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // Ignore close errors.
      }
      this.session = null;
    }
    this.callbacks.onStatus("disconnected");
  }

  private async handleServerMessage(message: LiveServerMessage): Promise<void> {
    const serverContent = message.serverContent;
    if (serverContent) {
      if (serverContent.interrupted) {
        this.callbacks.onInterrupted();
      }

      if (serverContent.inputTranscription?.text) {
        this.callbacks.onTranscript("user", serverContent.inputTranscription.text);
      }

      if (serverContent.outputTranscription?.text) {
        this.callbacks.onTranscript("assistant", serverContent.outputTranscription.text);
      }

      if (serverContent.modelTurn?.parts) {
        for (const part of serverContent.modelTurn.parts) {
          if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
            this.callbacks.onAudio(part.inlineData.data);
          }
        }
      }

      if (serverContent.turnComplete) {
        this.callbacks.onTurnComplete();
      }
    }

    if (message.toolCallCancellation?.ids) {
      const cancelledIds = new Set(message.toolCallCancellation.ids);
      for (const [taskId, pending] of this.pendingToolCalls.entries()) {
        if (cancelledIds.has(pending.callId)) {
          this.pendingToolCalls.delete(taskId);
        }
      }
    }

    if (message.toolCall?.functionCalls) {
      for (const call of message.toolCall.functionCalls) {
        if (!call.id || !call.name) continue;
        this.handleToolCall(call.id, call.name, (call.args ?? {}) as Record<string, unknown>);
      }
    }
  }

  private handleToolCall(callId: string, name: string, args: Record<string, unknown>): void {
    if (!this.session || this.closed) return;

    if (name === "dispatch_agent") {
      const rawAgent = typeof args.agent === "string" ? args.agent.toLowerCase() : "claude";
      const agent = isAgentName(rawAgent) ? rawAgent : "claude";
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      const repo = typeof args.repo === "string" ? args.repo : undefined;

      if (!prompt) {
        this.sendToolResponse(callId, name, { error: "Missing required prompt." });
        return;
      }

      const task = this.taskManager.dispatch({ agent, prompt, cwd: repo });
      this.pendingToolCalls.set(task.id, { callId, name });
      return;
    }

    if (name === "followup_agent") {
      const taskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!taskId || !prompt) {
        this.sendToolResponse(callId, name, { error: "task_id and prompt are required." });
        return;
      }
      try {
        const task = this.taskManager.followup(taskId, prompt);
        this.pendingToolCalls.set(task.id, { callId, name });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendToolResponse(callId, name, { error: msg });
      }
      return;
    }

    if (name === "list_tasks") {
      const tasks = this.taskManager.listTasks().map((t) => ({
        id: t.id,
        agent: t.agent,
        status: t.status,
        cwd: t.cwd,
        prompt: t.prompt,
        summary: t.summary,
      }));
      this.sendToolResponse(callId, name, { tasks });
      return;
    }

    if (name === "get_task_output") {
      const taskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
      const task = this.taskManager.getTask(taskId);
      if (!task) {
        this.sendToolResponse(callId, name, { error: `Task ${taskId} not found.` });
        return;
      }
      this.sendToolResponse(callId, name, {
        id: task.id,
        agent: task.agent,
        status: task.status,
        summary: task.summary,
        outputTail: task.output.slice(-2000),
        error: task.error,
      });
      return;
    }

    if (name === "cancel_task") {
      const taskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
      const result = this.taskManager.cancelTask(taskId);
      this.sendToolResponse(callId, name, result);
      return;
    }

    this.sendToolResponse(callId, name, { error: `Unknown tool: ${name}` });
  }

  private async handleTaskCompleted(task: TaskRecord): Promise<void> {
    if (!this.session || this.closed) return;
    const pending = this.pendingToolCalls.get(task.id);
    if (!pending) return;
    this.pendingToolCalls.delete(task.id);

    this.sendToolResponse(
      pending.callId,
      pending.name,
      {
        taskId: task.id,
        agent: task.agent,
        status: task.status,
        summary: task.summary ?? "",
        error: task.error,
        canFollowUp: Boolean(task.sessionId),
      },
      FunctionResponseScheduling.WHEN_IDLE,
    );
  }

  private sendToolResponse(
    id: string,
    name: string,
    response: Record<string, unknown>,
    scheduling?: FunctionResponseScheduling,
  ): void {
    if (!this.session || this.closed) return;
    this.session.sendToolResponse({
      functionResponses: [
        {
          id,
          name,
          response,
          ...(scheduling ? { scheduling } : {}),
        },
      ],
    });
  }
}
