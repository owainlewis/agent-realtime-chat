import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import { WorkspaceContext } from "../src/context.js";
import { OpenAIRealtimeBridge, buildOpenAISessionUpdate } from "../src/openai-realtime.js";
import { TaskManager } from "../src/task-manager.js";
import { buildVoiceToolSpecs } from "../src/voice-tools.js";

describe("Pure 6-tool dispatcher & OpenAIRealtimeBridge", () => {
  it("exposes strictly 6 dispatcher tools with no direct filesystem access", () => {
    const names = buildVoiceToolSpecs().map((t) => t.name);
    assert.deepEqual(names, [
      "dispatch_agent",
      "followup_agent",
      "list_tasks",
      "get_task_output",
      "cancel_task",
      "capture_screen",
    ]);

    const dispatchTool = buildVoiceToolSpecs().find((t) => t.name === "dispatch_agent");
    assert.ok(dispatchTool?.parameters.properties.agent?.enum?.includes("agy"));
    assert.ok(dispatchTool?.parameters.properties.agent?.enum?.includes("claude"));
    assert.ok(dispatchTool?.parameters.properties.agent?.enum?.includes("codex"));
  });

  it("builds a GA session.update payload with 24kHz PCM and semantic VAD", () => {
    const payload = buildOpenAISessionUpdate({
      instructions: "Test instructions",
      voiceName: "ash",
    }) as {
      type: string;
      session: {
        type: string;
        audio: {
          input: { format: { rate: number }; turn_detection: { type: string } };
          output: { voice: string };
        };
        tools: { name: string }[];
      };
    };

    assert.equal(payload.type, "session.update");
    assert.equal(payload.session.type, "realtime");
    assert.equal(payload.session.audio.input.format.rate, 24000);
    assert.equal(payload.session.audio.input.turn_detection.type, "semantic_vad");
    assert.equal(payload.session.audio.output.voice, "ash");
    assert.equal(payload.session.tools.length, 6);
  });

  it("streams audio, handles barge-in, executes tools, and pushes task completion", async () => {
    const receivedByServer: Record<string, unknown>[] = [];

    const mockServer = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => mockServer.once("listening", resolve));
    const port = (mockServer.address() as AddressInfo).port;

    const serverSocketPromise = new Promise<import("ws").WebSocket>((resolve) => {
      mockServer.once("connection", (ws) => {
        ws.on("message", (raw) => {
          receivedByServer.push(JSON.parse(raw.toString()) as Record<string, unknown>);
        });
        resolve(ws);
      });
    });

    const context = new WorkspaceContext({
      workspaceDir: process.cwd(),
      allowedRoots: [process.cwd()],
      reposRoot: null,
      skillsDirs: [],
      contextDirs: [],
      contextFiles: [],
    });

    const taskManager = new TaskManager({
      workspaceDir: process.cwd(),
      allowedRoots: [process.cwd()],
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      requireApproval: false,
      silentAudit: true,
    });

    const audioChunks: string[] = [];
    let interruptedCount = 0;
    const transcripts: { role: string; text: string }[] = [];

    const bridge = new OpenAIRealtimeBridge(
      {
        apiKey: "test-key",
        model: "gpt-realtime",
        voiceName: "ash",
        workspaceDir: process.cwd(),
        baseUrl: `ws://127.0.0.1:${port}`,
      },
      taskManager,
      context,
      {
        onAudio: (chunk) => audioChunks.push(chunk),
        onInterrupted: () => {
          interruptedCount += 1;
        },
        onTurnComplete: () => {},
        onTranscript: (role, text) => transcripts.push({ role, text }),
        onStatus: () => {},
        onError: (msg) => assert.fail(`Unexpected bridge error: ${msg}`),
        onRequestScreenCapture: async () => ({ ok: false, message: "unsupported" }),
      },
    );

    try {
      await bridge.connect();
      const serverWs = await serverSocketPromise;

      bridge.sendAudio("AAAA");
      serverWs.send(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
      serverWs.send(JSON.stringify({ type: "response.output_audio.delta", delta: "BBBB" }));
      serverWs.send(
        JSON.stringify({
          type: "response.output_audio_transcript.delta",
          delta: "Starting task 1.",
        }),
      );
      serverWs.send(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "call_1",
          name: "dispatch_agent",
          arguments: JSON.stringify({ agent: "mock", prompt: "Verify OpenAI bridge" }),
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 600));

      assert.equal(interruptedCount, 1);
      assert.deepEqual(audioChunks, ["BBBB"]);
      assert.ok(transcripts.some((t) => t.role === "assistant" && t.text.includes("Starting")));
      assert.ok(receivedByServer.some((e) => e.type === "session.update"));
      assert.ok(receivedByServer.some((e) => e.type === "input_audio_buffer.append"));
      assert.ok(
        receivedByServer.some(
          (e) =>
            e.type === "conversation.item.create" &&
            (e.item as { type?: string })?.type === "function_call_output",
        ),
      );
      assert.ok(
        receivedByServer.some(
          (e) =>
            e.type === "conversation.item.create" &&
            JSON.stringify(e.item).includes("[TASK_COMPLETED]"),
        ),
      );
    } finally {
      bridge.close();
      taskManager.shutdown();
      mockServer.close();
    }
  });
});
