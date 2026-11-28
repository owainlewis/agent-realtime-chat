import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TaskManager, type TaskRecord } from "../src/task-manager.js";

function waitForCompletion(manager: TaskManager, taskId: string): Promise<TaskRecord> {
  return new Promise((resolve) => {
    const off = manager.onComplete((task) => {
      if (task.id === taskId) {
        off();
        resolve(task);
      }
    });
  });
}

describe("TaskManager", () => {
  it("dispatches mock tasks asynchronously and preserves sessionId on followup", async () => {
    const manager = new TaskManager({
      workspaceDir: process.cwd(),
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
    });

    const firstDone = new Promise<TaskRecord>((resolve) => {
      const off = manager.onComplete((task) => {
        if (task.id === "task-1") {
          off();
          resolve(task);
        }
      });
    });

    const initial = manager.dispatch({ agent: "mock", prompt: "Inspect auth module" });
    assert.equal(initial.id, "task-1");
    assert.equal(initial.status, "running");

    const finished = await firstDone;
    assert.equal(finished.status, "completed");
    assert.match(finished.summary ?? "", /Mock completed: Inspect auth module/);
    assert.ok(finished.sessionId?.startsWith("mock-session-"));

    const followupDone = waitForCompletion(manager, "task-2");
    const followup = manager.followup("task-1", "Add unit tests");
    assert.equal(followup.id, "task-2");
    assert.equal(followup.sessionId, finished.sessionId);

    const followupFinished = await followupDone;
    assert.equal(followupFinished.status, "completed");
    assert.equal(followupFinished.sessionId, finished.sessionId);
    assert.equal(manager.listTasks().length, 2);
  });

  it("cancels a running task cleanly", async () => {
    const manager = new TaskManager({
      workspaceDir: process.cwd(),
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
    });

    const task = manager.dispatch({ agent: "mock", prompt: "Long task" });
    const cancelResult = manager.cancelTask(task.id);
    assert.equal(cancelResult.ok, true);

    const updated = manager.getTask(task.id);
    assert.equal(updated?.status, "cancelled");
  });
});
