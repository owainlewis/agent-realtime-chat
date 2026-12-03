import {
  EndSensitivity,
  type FunctionDeclaration,
  GoogleGenAI,
  type LiveServerMessage,
  Modality,
  type Schema,
  type Session,
  StartSensitivity,
  Type,
} from "@google/genai";
import type { WorkspaceContext } from "./context.js";
import type { TaskManager, TaskRecord } from "./task-manager.js";
import {
  type ToolParamSchema,
  type VoiceBridge,
  type VoiceBridgeCallbacks,
  buildVoiceSystemInstruction,
  buildVoiceToolSpecs,
  executeVoiceTool,
  formatTaskCompletionMessage,
} from "./voice-tools.js";

export interface LiveBridgeConfig {
  apiKey: string;
  model: string;
  voiceName: string;
  workspaceDir: string;
  silenceDurationMs: number | null;
  thinkingBudget: number | null;
}

const MAX_AUTO_RECONNECTS = 2;
const RECONNECT_DELAY_MS = 350;
const HEALTHY_SESSION_RESET_MS = 15_000;

function toGeminiSchema(param: ToolParamSchema): Schema {
  const schema: Schema = {
    type: param.type === "object" ? Type.OBJECT : Type.STRING,
  };
  if (param.description !== undefined) schema.description = param.description;
  if (param.enum !== undefined) schema.enum = param.enum;
  if (param.required !== undefined) schema.required = param.required;
  if (param.properties !== undefined) {
    schema.properties = Object.fromEntries(
      Object.entries(param.properties).map(([k, v]) => [k, toGeminiSchema(v)]),
    );
  }
  return schema;
}

function buildGeminiToolDeclarations(context?: WorkspaceContext): FunctionDeclaration[] {
  return buildVoiceToolSpecs(context).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters),
  }));
}

function isFatalCloseReason(code: number, reason: string): boolean {
  if (code === 1008) return true;
  const lower = reason.toLowerCase();
  return (
    lower.includes("api key") ||
    lower.includes("permission") ||
    lower.includes("unauthenticated") ||
    lower.includes("not found") ||
    lower.includes("quota")
  );
}

export class GeminiLiveBridge implements VoiceBridge {
  public readonly provider = "gemini" as const;
  public readonly inputSampleRate = 16000;

  private session: Session | null = null;
  private unsubscribeComplete: (() => void) | null = null;
  private ready = false;
  private closed = false;
  private inFlightToolCalls = 0;
  private readonly cancelledCallIds = new Set<string>();
  private readonly pendingCompletions: TaskRecord[] = [];
  private resumptionHandle: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private lastOutboundType = "none";

  constructor(
    private readonly config: LiveBridgeConfig,
    private readonly taskManager: TaskManager,
    private readonly workspaceContext: WorkspaceContext,
    private readonly callbacks: VoiceBridgeCallbacks,
  ) {}

  async connect(): Promise<void> {
    if (!this.config.apiKey) {
      throw new Error("GEMINI_API_KEY is not set. Add it to .env or your environment.");
    }

    this.callbacks.onStatus("connecting");
    if (!this.unsubscribeComplete) {
      this.unsubscribeComplete = this.taskManager.onComplete((task) => {
        this.handleTaskCompleted(task);
      });
    }

    await this.openSession();
  }

  private async openSession(): Promise<void> {
    if (this.closed) return;

    const ai = new GoogleGenAI({
      apiKey: this.config.apiKey,
      httpOptions: { apiVersion: "v1beta" },
    });

    const session = await ai.live.connect({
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
        sessionResumption: this.resumptionHandle ? { handle: this.resumptionHandle } : {},
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [
            {
              text: buildVoiceSystemInstruction(
                this.config.workspaceDir,
                this.workspaceContext,
                this.taskManager.requireApproval,
                true,
                this.taskManager.defaultAgent,
              ),
            },
          ],
        },
        tools: [{ functionDeclarations: buildGeminiToolDeclarations(this.workspaceContext) }],
      },
      callbacks: {
        onopen: () => {
          // Wait for setupComplete before marking ready to stream audio frames.
        },
        onmessage: (message: LiveServerMessage) => {
          void this.handleServerMessage(message);
        },
        onerror: (event) => {
          const message = event.message || "Gemini Live WebSocket error";
          console.error(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: "gemini.error",
              model: this.config.model,
              lastOutboundType: this.lastOutboundType,
              message,
            }),
          );
          if (!this.closed) {
            this.callbacks.onError(message);
          }
        },
        onclose: (event) => {
          if (this.session === session) {
            this.session = null;
          }
          this.ready = false;
          this.inFlightToolCalls = 0;
          if (this.healthyTimer) {
            clearTimeout(this.healthyTimer);
            this.healthyTimer = null;
          }
          if (this.closed) return;

          const code = typeof event.code === "number" ? event.code : 0;
          const reason = typeof event.reason === "string" ? event.reason : "";
          const canRecover =
            !isFatalCloseReason(code, reason) && this.reconnectAttempts < MAX_AUTO_RECONNECTS;

          console.log(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: "gemini.close",
              model: this.config.model,
              code,
              reason,
              lastOutboundType: this.lastOutboundType,
              willReconnect: canRecover,
              attempt: this.reconnectAttempts + 1,
            }),
          );

          if (canRecover) {
            // Reset resumption handle on 1007 / CONTENT_TYPE_AUDIO so we open a clean session.
            if (code === 1007 || reason.includes("CONTENT_TYPE_AUDIO")) {
              this.resumptionHandle = null;
            }
            this.reconnectAttempts += 1;
            this.callbacks.onStatus("connecting");
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              void this.openSession().catch((err) => {
                if (this.closed) return;
                const msg = err instanceof Error ? err.message : String(err);
                this.callbacks.onStatus("disconnected");
                this.callbacks.onError(`Gemini Live reconnect failed: ${msg}`);
              });
            }, RECONNECT_DELAY_MS);
            return;
          }

          this.callbacks.onStatus("disconnected");
          if (reason) {
            this.callbacks.onError(`Gemini Live closed: ${reason}`);
          }
        },
      },
    });

    if (this.closed) {
      try {
        session.close();
      } catch {
        // Ignore close errors.
      }
      return;
    }

    this.session = session;
  }

  sendAudio(base64Pcm16k: string): void {
    if (
      !this.session ||
      !this.ready ||
      this.closed ||
      this.inFlightToolCalls > 0 ||
      !base64Pcm16k
    ) {
      return;
    }
    this.lastOutboundType = "audio";
    this.session.sendRealtimeInput({
      audio: {
        data: base64Pcm16k,
        mimeType: "audio/pcm;rate=16000",
      },
    });
  }

  sendImageFrame(base64Jpeg: string, caption?: string): void {
    if (!this.session || !this.ready || this.closed || !base64Jpeg) return;
    this.lastOutboundType = "video";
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
    if (!this.session || !this.ready || this.closed) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.callbacks.onTranscript("user", trimmed);
    this.lastOutboundType = "text";
    this.session.sendRealtimeInput({ text: trimmed });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.inFlightToolCalls = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
    this.unsubscribeComplete?.();
    this.unsubscribeComplete = null;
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
    if (message.setupComplete && !this.ready && !this.closed) {
      this.ready = true;
      this.callbacks.onStatus("connected");
      if (this.healthyTimer) clearTimeout(this.healthyTimer);
      this.healthyTimer = setTimeout(() => {
        this.reconnectAttempts = 0;
      }, HEALTHY_SESSION_RESET_MS);
      this.flushPendingCompletions();
    }

    if (message.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = message.sessionResumptionUpdate.newHandle;
    }

    if (message.toolCallCancellation?.ids) {
      for (const id of message.toolCallCancellation.ids) {
        if (id) this.cancelledCallIds.add(id);
      }
    }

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
        this.flushPendingCompletions();
      }
    }

    if (message.toolCall?.functionCalls && message.toolCall.functionCalls.length > 0) {
      const calls = message.toolCall.functionCalls.filter(
        (c): c is { id: string; name: string; args?: Record<string, unknown> } =>
          Boolean(c.id && c.name),
      );
      if (calls.length > 0) {
        void this.handleToolCalls(calls);
      }
    }
  }

  private async handleToolCalls(
    calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>,
  ): Promise<void> {
    const activeSession = this.session;
    if (!activeSession || this.closed) return;

    this.inFlightToolCalls += calls.length;
    try {
      const results = await Promise.all(
        calls.map(async (call) => {
          const response = await executeVoiceTool(call.name, call.args ?? {}, {
            taskManager: this.taskManager,
            workspaceContext: this.workspaceContext,
            onRequestScreenCapture: this.callbacks.onRequestScreenCapture,
            supportsScreenVision: true,
          });
          return { id: call.id, name: call.name, response };
        }),
      );

      // Verify this session is still the live active session after awaiting tool execution.
      if (this.session !== activeSession || this.closed) return;

      const functionResponses = results.filter((item) => {
        if (this.cancelledCallIds.has(item.id)) {
          this.cancelledCallIds.delete(item.id);
          return false;
        }
        return true;
      });

      if (functionResponses.length === 0) return;

      this.lastOutboundType = "toolResponse";
      activeSession.sendToolResponse({ functionResponses });
    } finally {
      this.inFlightToolCalls = Math.max(0, this.inFlightToolCalls - calls.length);
      if (this.inFlightToolCalls === 0) {
        this.flushPendingCompletions();
      }
    }
  }

  private handleTaskCompleted(task: TaskRecord): void {
    if (this.closed) return;
    if (!this.session || !this.ready || this.inFlightToolCalls > 0) {
      this.pendingCompletions.push(task);
      return;
    }
    this.deliverTaskCompletion(task);
  }

  private flushPendingCompletions(): void {
    if (!this.session || !this.ready || this.closed || this.inFlightToolCalls > 0) return;
    while (this.pendingCompletions.length > 0) {
      const next = this.pendingCompletions.shift();
      if (next) this.deliverTaskCompletion(next);
    }
  }

  private deliverTaskCompletion(task: TaskRecord): void {
    if (!this.session || !this.ready || this.closed) return;
    this.lastOutboundType = "taskCompleted";
    this.session.sendRealtimeInput({
      text: formatTaskCompletionMessage(task),
    });
  }
}
