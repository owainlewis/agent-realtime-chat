import {
  Behavior,
  EndSensitivity,
  type FunctionDeclaration,
  FunctionResponseScheduling,
  GoogleGenAI,
  type LiveServerMessage,
  Modality,
  type Session,
  StartSensitivity,
  Type,
} from "@google/genai";
import { AGENT_ADAPTERS, isAgentName } from "./agents.js";
import type { WorkspaceContext } from "./context.js";
import type { TaskManager, TaskRecord } from "./task-manager.js";

export interface LiveBridgeConfig {
  apiKey: string;
  model: string;
  voiceName: string;
  workspaceDir: string;
  silenceDurationMs: number | null;
  thinkingBudget: number | null;
}

export interface LiveBridgeCallbacks {
  onAudio: (base64Pcm24k: string) => void;
  onInterrupted: () => void;
  onTurnComplete: () => void;
  onTranscript: (role: "user" | "assistant", text: string) => void;
  onStatus: (status: "connecting" | "connected" | "disconnected") => void;
  onError: (message: string) => void;
  onRequestScreenCapture: () => Promise<{ ok: boolean; message: string }>;
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "dispatch_agent",
    description:
      "Queue or start a coding agent asynchronously in the background. Use this whenever the user asks to write code, fix a bug, review code, or run a multi-step task. Runs non-blocking so you can keep talking while it works.",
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
          description: "Optional repo name or relative directory within the allowed workspace.",
        },
        skill: {
          type: Type.STRING,
          description:
            "Optional skill name from the available skills list (like 'code-review', 'bug-fix') to instruct the agent to follow.",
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
    name: "list_files",
    description:
      "List files in the workspace or a repo directory quickly without spawning a coding agent.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "Optional repo name or relative directory path.",
        },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read a local file quickly so you can answer questions about code, docs, or context directly by voice.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: "File path relative to the workspace or prefixed with a repo name.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "read_skill",
    description: "Read the full SKILL.md instructions for one of the workspace skills by name.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: {
          type: Type.STRING,
          description: "The skill name, such as 'code-review' or 'bug-fix'.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "capture_screen",
    description:
      "Capture a fresh single screenshot of the user's linked screen so you can inspect what they are looking at (errors, UI, code, terminal).",
    parameters: {
      type: Type.OBJECT,
      properties: {},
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
    description: "Stop or reject a coding agent task.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        task_id: {
          type: Type.STRING,
          description: "The task ID to cancel, such as 'task-1'.",
        },
      },
      required: ["task_id"],
    },
  },
];

function buildSystemInstruction(
  workspaceDir: string,
  context: WorkspaceContext,
  requireApproval: boolean,
): string {
  const agentList = Object.values(AGENT_ADAPTERS)
    .map((a) => `${a.name} (${a.label})`)
    .join(", ");

  const vocabTerms = Array.from(
    new Set([
      "Claude Code",
      "Codex",
      "Pi",
      "Gemini Live",
      "TypeScript",
      "GitHub",
      "SKILL.md",
      ...context.snapshot.repos.map((r) => r.name),
      ...context.snapshot.skills.map((s) => s.name),
    ]),
  ).join(", ");

  const contextSummary = context.formatPromptSummary();

  return [
    "You are a calm, fast, real-time voice coordinator for software engineering.",
    "You converse naturally with the user, answer quick questions by reading local files/skills directly, and dispatch coding or multi-step work to background CLI agents.",
    `Available coding agents: ${agentList}. Default workspace: ${workspaceDir}.`,
    `Vocabulary hint (user frequently mentions these terms): ${vocabTerms}.`,
    "Rules for speaking and accuracy:",
    "- Keep spoken replies short (1 to 3 plain sentences). No markdown, bullet points, or long file paths.",
    "- If the user's audio is unclear or could mean two different tasks/files, ask one quick clarifying question before dispatching a coding agent.",
    "- For quick questions about files, docs, or skills, call read_file, list_files, or read_skill directly so you answer in seconds.",
    "- For coding, debugging, refactoring, or running a skill end-to-end, call dispatch_agent right away. Default to 'claude' unless the user names 'codex', 'pi', or 'mock'. Pass the repo name and skill name whenever relevant.",
    requireApproval
      ? "- Human approval mode is ON: when you call dispatch_agent, tell the user the task is queued and ask them to click Approve in the UI to start execution."
      : "- Because dispatch_agent and followup_agent are non-blocking, immediately confirm what you started in one short sentence and stay ready to talk or be interrupted.",
    "- If the user asks you to look at their screen or check what is on screen, call capture_screen.",
    "- When a background task finishes, give a brief spoken summary of the result and ask if they want a follow-up.",
    "- Always refer to tasks by their short ID (like 'task 1').",
    contextSummary ? `\n${contextSummary}` : "",
  ]
    .filter(Boolean)
    .join("\n");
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
    private readonly workspaceContext: WorkspaceContext,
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
        ...(this.config.silenceDurationMs !== null
          ? {
              realtimeInputConfig: {
                automaticActivityDetection: {
                  disabled: false,
                  startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
                  endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
                  prefixPaddingMs: 100,
                  silenceDurationMs: this.config.silenceDurationMs,
                },
              },
            }
          : {}),
        ...(this.config.thinkingBudget !== null
          ? { thinkingConfig: { thinkingBudget: this.config.thinkingBudget } }
          : {}),
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [
            {
              text: buildSystemInstruction(
                this.config.workspaceDir,
                this.workspaceContext,
                this.taskManager.requireApproval,
              ),
            },
          ],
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

  sendImageFrame(base64Jpeg: string, caption?: string): void {
    if (!this.session || this.closed) return;
    this.session.sendRealtimeInput({
      video: {
        data: base64Jpeg,
        mimeType: "image/jpeg",
      },
    });
    if (caption?.trim()) {
      this.sendText(caption);
    }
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
        void this.handleToolCall(call.id, call.name, (call.args ?? {}) as Record<string, unknown>);
      }
    }
  }

  private async handleToolCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    if (!this.session || this.closed) return;

    if (name === "dispatch_agent") {
      const rawAgent = typeof args.agent === "string" ? args.agent.toLowerCase() : "claude";
      const agent = isAgentName(rawAgent) ? rawAgent : "claude";
      const rawPrompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      const repo = typeof args.repo === "string" ? args.repo : undefined;
      const skillName = typeof args.skill === "string" ? args.skill.trim() : "";

      if (!rawPrompt) {
        this.sendToolResponse(callId, name, { error: "Missing required prompt." });
        return;
      }

      const resolvedRepo = this.workspaceContext.resolveRepoDir(repo);
      if (!resolvedRepo.ok) {
        this.sendToolResponse(callId, name, { error: resolvedRepo.error });
        return;
      }

      let prompt = rawPrompt;
      if (skillName) {
        const skill = this.workspaceContext.getSkill(skillName);
        if (skill) {
          prompt = `Follow the skill instructions in ${skill.path}.\n\nTask: ${rawPrompt}`;
        }
      }

      const task = this.taskManager.dispatch({ agent, prompt, cwd: resolvedRepo.path });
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

    if (name === "list_files") {
      const pathArg = typeof args.path === "string" ? args.path : undefined;
      const result = this.workspaceContext.listFiles(pathArg);
      this.sendToolResponse(callId, name, result);
      return;
    }

    if (name === "read_file") {
      const pathArg = typeof args.path === "string" ? args.path : "";
      if (!pathArg) {
        this.sendToolResponse(callId, name, { error: "Missing required path." });
        return;
      }
      const result = this.workspaceContext.readFile(pathArg);
      this.sendToolResponse(callId, name, result);
      return;
    }

    if (name === "read_skill") {
      const skillName = typeof args.name === "string" ? args.name : "";
      if (!skillName) {
        this.sendToolResponse(callId, name, { error: "Missing required skill name." });
        return;
      }
      const result = this.workspaceContext.readSkill(skillName);
      this.sendToolResponse(callId, name, result);
      return;
    }

    if (name === "capture_screen") {
      const result = await this.callbacks.onRequestScreenCapture();
      this.sendToolResponse(callId, name, result);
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
