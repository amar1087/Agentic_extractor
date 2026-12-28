// tests/unit/queue.test.ts
// PURPOSE: The in-process job queue: ordering, concurrency, resumes and recovery.

import { beforeEach, describe, expect, it, vi } from "vitest";

const runJob = vi.fn();
const resumeJob = vi.fn();
const updateJob = vi.fn();
const findMany = vi.fn();
vi.mock("../../src/agent/graph.js", () => ({ runJob, resumeJob }));
vi.mock("../../src/events/bus.js", () => ({ updateJob }));
vi.mock("../../src/db/client.js", () => ({ prisma: { ingestionJob: { findMany } } }));

// Fresh queue state (module-level arrays) for each test
async function loadQueue(concurrency = 1) {
  vi.resetModules();
  const { config } = await import("../../src/config.js");
  config.llm.concurrency = concurrency;
  return import("../../src/queue/queue.js");
}

function deferred() {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  runJob.mockReset();
  resumeJob.mockReset();
  updateJob.mockReset().mockResolvedValue({});
  findMany.mockReset();
});

describe("in-process job queue", () => {
  it("runs one job at a time with LLM_CONCURRENCY=1", async () => {
    const q = await loadQueue(1);
    const first = deferred();
    runJob.mockImplementationOnce(() => first.promise).mockResolvedValue({});
    q.enqueueJob("a");
    q.enqueueJob("b");
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(q.queueDepth()).toEqual({ pending: 1, active: 1 });
    first.resolve();
    await flush();
    expect(runJob).toHaveBeenLastCalledWith("b");
  });

  it("runs several at once with higher concurrency", async () => {
    const q = await loadQueue(2);
    runJob.mockReturnValue(new Promise(() => {}));
    ["a", "b", "c"].forEach(q.enqueueJob);
    expect(runJob).toHaveBeenCalledTimes(2);
    expect(q.queueDepth()).toEqual({ pending: 1, active: 2 });
  });

  it("ignores a job that's already queued or running", async () => {
    const q = await loadQueue(1);
    runJob.mockReturnValue(new Promise(() => {}));
    q.enqueueJob("a");
    q.enqueueJob("b");
    q.enqueueJob("a");
    q.enqueueJob("b");
    expect(q.queueDepth()).toEqual({ pending: 1, active: 1 });
  });

  it("resumes a reviewed job with the decision", async () => {
    const q = await loadQueue(1);
    resumeJob.mockResolvedValue({});
    const decision = { action: "APPROVE" as const, decidedBy: "r@x.test" };
    q.enqueueResume("a", decision);
    expect(resumeJob).toHaveBeenCalledWith("a", decision);
  });

  it("marks a crashed job FAILED and keeps processing", async () => {
    const q = await loadQueue(1);
    vi.spyOn(console, "error").mockImplementation(() => {});
    runJob.mockRejectedValueOnce(new Error("checkpointer down")).mockResolvedValue({});
    q.enqueueJob("a");
    q.enqueueJob("b");
    await flush();
    expect(updateJob).toHaveBeenCalledWith("a", { status: "FAILED", currentNode: null, errors: ["checkpointer down"] });
    expect(runJob).toHaveBeenLastCalledWith("b");
  });

  it("recovers QUEUED and RUNNING jobs on boot, oldest first", async () => {
    const q = await loadQueue(5);
    runJob.mockReturnValue(new Promise(() => {}));
    findMany.mockResolvedValue([{ id: "old" }, { id: "new" }]);
    expect(await q.recoverJobs()).toBe(2);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: { in: ["QUEUED", "RUNNING"] } }, orderBy: { createdAt: "asc" } }));
    expect(runJob.mock.calls.map((c) => c[0])).toEqual(["old", "new"]);
  });
});
