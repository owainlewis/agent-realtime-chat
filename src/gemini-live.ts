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

function buildGeminiToolDeclarations(): FunctionDeclaration[] {
  return buildVoiceToolSpecs().map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters),
  }));
}

export class GeminiLiveBridge implements VoiceBridge {
  public readonly provider = "gemini" as const;
  public readonly inputSampleRate = 16000;

  private session: Session | null = null;
  private unsubscribeComplete: (() => void) | null = null;
  private ready = false;
  private closed = false;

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
    this.unsubscribeComplete = this.taskManager.onComplete((task) => {
      this.handleTaskCompleted(task);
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
              text: buildVoiceSystemInstruction(
                this.config.workspaceDir,
                this.workspaceContext,
                this.taskManager.requireApproval,
                true,
              ),
            },
          ],
        },
        tools: [{ functionDeclarations: buildGeminiToolDeclarations() }],
      },
      callbacks: {
        onopen: () => {
          // Wait for setupComplete before marking ready to stream audio frames.
        },
        onmessage: (message: LiveServerMessage) => {
          void this.handleServerMessage(message);
        },
        onerror: (event) => {
          this.callbacks.onError(event.message || "Gemini Live WebSocket error");
        },
        onclose: (event) => {
          this.ready = false;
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
    if (!this.session || !this.ready || this.closed) return;
    this.session.sendRealtimeInput({
      audio: {
        data: base64Pcm16k,
        mimeType: "audio/pcm;rate=16000",
      },
    });
  }

  sendImageFrame(base64Jpeg: string, caption?: string): void {
    if (!this.session || !this.ready || this.closed) return;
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
    // Use sendRealtimeInput({ text }) instead of sendClientContent so Gemini native-audio
    // sessions never fail with CONTENT_TYPE_AUDIO when interleaving text and live audio.
    this.session.sendRealtimeInput({ text: trimmed });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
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

    const response = await executeVoiceTool(name, args, {
      taskManager: this.taskManager,
      workspaceContext: this.workspaceContext,
      onRequestScreenCapture: this.callbacks.onRequestScreenCapture,
      supportsScreenVision: true,
    });

    if (!this.session || this.closed) return;
    this.session.sendToolResponse({
      functionResponses: [
        {
          id: callId,
          name,
          response,
        },
      ],
    });
  }

  private handleTaskCompleted(task: TaskRecord): void {
    if (!this.session || !this.ready || this.closed) return;
    // Send completion update via realtime input text (never sendClientContent during live audio).
    this.session.sendRealtimeInput({
      text: formatTaskCompletionMessage(task),
    });
  }
}
