import WebSocket from "ws";
import type { WorkspaceContext } from "./context.js";
import type { TaskManager, TaskRecord } from "./task-manager.js";
import {
  type VoiceBridge,
  type VoiceBridgeCallbacks,
  buildVoiceSystemInstruction,
  buildVoiceToolSpecs,
  executeVoiceTool,
  formatTaskCompletionMessage,
} from "./voice-tools.js";

export interface OpenAIRealtimeConfig {
  apiKey: string;
  model: string;
  voiceName: string;
  workspaceDir: string;
  baseUrl?: string;
}

interface RealtimeServerEvent {
  type?: string;
  delta?: string;
  transcript?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  error?: { message?: string; code?: string };
}

export function buildOpenAISessionUpdate(options: {
  instructions: string;
  voiceName: string;
  context?: WorkspaceContext;
}): Record<string, unknown> {
  return {
    type: "session.update",
    session: {
      type: "realtime",
      instructions: options.instructions,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          turn_detection: {
            type: "semantic_vad",
            eagerness: "medium",
            create_response: true,
            interrupt_response: true,
          },
          transcription: {
            model: "gpt-4o-mini-transcribe",
          },
        },
        output: {
          format: { type: "audio/pcm", rate: 24000 },
          voice: options.voiceName,
        },
      },
      tools: buildVoiceToolSpecs(options.context).map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      tool_choice: "auto",
    },
  };
}

export class OpenAIRealtimeBridge implements VoiceBridge {
  public readonly provider = "openai" as const;
  public readonly inputSampleRate = 24000;

  private ws: WebSocket | null = null;
  private unsubscribeComplete: (() => void) | null = null;
  private closed = false;
  private sessionConfigured = false;

  constructor(
    private readonly config: OpenAIRealtimeConfig,
    private readonly taskManager: TaskManager,
    private readonly workspaceContext: WorkspaceContext,
    private readonly callbacks: VoiceBridgeCallbacks,
  ) {}

  async connect(): Promise<void> {
    if (!this.config.apiKey) {
      throw new Error("OPENAI_API_KEY is not set. Add it to .env or your environment.");
    }

    this.callbacks.onStatus("connecting");
    this.unsubscribeComplete = this.taskManager.onComplete((task) => {
      this.handleTaskCompleted(task);
    });

    const baseUrl = this.config.baseUrl ?? "wss://api.openai.com/v1/realtime";
    const url = `${baseUrl}?model=${encodeURIComponent(this.config.model)}`;

    await new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;
      const ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
        },
      });
      this.ws = ws;

      ws.on("open", () => {
        if (this.closed) {
          ws.close();
          return;
        }
        const instructions = buildVoiceSystemInstruction(
          this.config.workspaceDir,
          this.workspaceContext,
          this.taskManager.requireApproval,
          false,
          this.taskManager.defaultAgent,
        );
        this.sendEvent(
          buildOpenAISessionUpdate({
            instructions,
            voiceName: this.config.voiceName,
            context: this.workspaceContext,
          }),
        );
        this.sessionConfigured = true;
        this.callbacks.onStatus("connected");
        if (!settled) {
          settled = true;
          resolveConnect();
        }
      });

      ws.on("message", (raw: WebSocket.RawData) => {
        void this.handleMessage(raw.toString());
      });

      ws.on("error", (err: Error) => {
        if (!settled) {
          settled = true;
          rejectConnect(err);
        } else {
          this.callbacks.onError(err.message || "OpenAI Realtime WebSocket error");
        }
      });

      ws.on("close", (code: number, reasonBuf: Buffer) => {
        const reason = reasonBuf.toString();
        if (!settled) {
          settled = true;
          rejectConnect(new Error(reason || `OpenAI Realtime closed with code ${code}`));
        } else if (!this.closed) {
          this.callbacks.onStatus("disconnected");
          if (reason) {
            this.callbacks.onError(`OpenAI Realtime closed (${code}): ${reason}`);
          }
        }
      });
    });
  }

  sendAudio(base64Pcm24k: string): void {
    if (!this.ws || this.closed || !this.sessionConfigured) return;
    this.sendEvent({
      type: "input_audio_buffer.append",
      audio: base64Pcm24k,
    });
  }

  sendText(text: string): void {
    if (!this.ws || this.closed) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.callbacks.onTranscript("user", trimmed);
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: trimmed }],
      },
    });
    this.sendEvent({ type: "response.create" });
  }

  sendImageFrame(_base64Jpeg: string, _caption?: string): void {
    this.callbacks.onError(
      "Screen snapshots are only supported on Gemini Live. Switch provider to Gemini Live to share your screen.",
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeComplete?.();
    this.unsubscribeComplete = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    this.callbacks.onStatus("disconnected");
  }

  private sendEvent(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private async handleMessage(raw: string): Promise<void> {
    let event: RealtimeServerEvent;
    try {
      event = JSON.parse(raw) as RealtimeServerEvent;
    } catch {
      return;
    }

    switch (event.type) {
      case "input_audio_buffer.speech_started":
        this.callbacks.onInterrupted();
        break;

      case "response.output_audio.delta":
      case "response.audio.delta":
        if (event.delta) {
          this.callbacks.onAudio(event.delta);
        }
        break;

      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        if (event.delta) {
          this.callbacks.onTranscript("assistant", event.delta);
        }
        break;

      case "conversation.item.input_audio_transcription.completed":
        if (event.transcript?.trim()) {
          this.callbacks.onTranscript("user", event.transcript.trim());
        }
        break;

      case "response.function_call_arguments.done":
        if (event.call_id && event.name) {
          await this.handleFunctionCall(event.call_id, event.name, event.arguments ?? "{}");
        }
        break;

      case "response.done":
        this.callbacks.onTurnComplete();
        break;

      case "error":
        this.callbacks.onError(event.error?.message || "OpenAI Realtime API error");
        break;

      default:
        break;
    }
  }

  private async handleFunctionCall(callId: string, name: string, rawArgs: string): Promise<void> {
    const activeWs = this.ws;
    if (!activeWs || this.closed) return;
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(rawArgs) as Record<string, unknown>;
    } catch {
      args = {};
    }

    const result = await executeVoiceTool(name, args, {
      taskManager: this.taskManager,
      workspaceContext: this.workspaceContext,
      onRequestScreenCapture: this.callbacks.onRequestScreenCapture,
      supportsScreenVision: false,
    });

    if (this.ws !== activeWs || this.closed) return;

    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(result),
      },
    });
    this.sendEvent({ type: "response.create" });
  }

  private handleTaskCompleted(task: TaskRecord): void {
    if (!this.ws || this.closed || !this.sessionConfigured) return;
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: formatTaskCompletionMessage(task) }],
      },
    });
    this.sendEvent({ type: "response.create" });
  }
}
