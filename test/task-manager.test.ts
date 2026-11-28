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
      allowedRoots: [process.cwd()],
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      requireApproval: false,
      silentAudit: true,
    });

    const firstDone = waitForCompletion(manager, "task-1");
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

  it("holds tasks in pending_approval when requireApproval is enabled until approved or rejected", async () => {
    const manager = new TaskManager({
      workspaceDir: process.cwd(),
      allowedRoots: [process.cwd()],
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      requireApproval: true,
      silentAudit: true,
    });

    const queued = manager.dispatch({ agent: "mock", prompt: "Run refactor", skill: "bug-fix" });
    assert.equal(queued.status, "pending_approval");
    assert.equal(queued.skill, "bug-fix");

    const done = waitForCompletion(manager, queued.id);
    const approved = manager.approveTask(queued.id);
    assert.equal(approved.ok, true);
    assert.equal(approved.task?.status, "running");

    const finished = await done;
    assert.equal(finished.status, "completed");

    const second = manager.dispatch({ agent: "mock", prompt: "Unwanted edit" });
    assert.equal(second.status, "pending_approval");
    const rejected = manager.rejectTask(second.id);
    assert.equal(rejected.ok, true);
    assert.equal(manager.getTask(second.id)?.status, "cancelled");
  });

  it("enforces allowedRoots, maxConcurrentTasks, and task timeouts", async () => {
    const manager = new TaskManager({
      workspaceDir: process.cwd(),
      allowedRoots: [process.cwd()],
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      requireApproval: false,
      maxConcurrentTasks: 1,
      taskTimeoutMs: 60,
      silentAudit: true,
    });

    assert.throws(
      () => manager.dispatch({ agent: "mock", prompt: "Escape", cwd: "/tmp" }),
      /outside allowed workspace roots/,
    );

    const t1Done = waitForCompletion(manager, "task-1");
    manager.dispatch({ agent: "mock", prompt: "First task" });

    assert.throws(
      () => manager.dispatch({ agent: "mock", prompt: "Second task" }),
      /Maximum concurrent tasks/,
    );

    const timedOut = await t1Done;
    assert.equal(timedOut.status, "failed");
    assert.match(timedOut.error ?? "", /timed out/);
    manager.shutdown();
  });

  it("cancels a running task cleanly", async () => {
    const manager = new TaskManager({
      workspaceDir: process.cwd(),
      allowedRoots: [process.cwd()],
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      requireApproval: false,
      silentAudit: true,
    });

    const task = manager.dispatch({ agent: "mock", prompt: "Long task" });
    const cancelResult = manager.cancelTask(task.id);
    assert.equal(cancelResult.ok, true);

    const updated = manager.getTask(task.id);
    assert.equal(updated?.status, "cancelled");
  });
});
