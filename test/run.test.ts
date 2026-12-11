import assert from "node:assert/strict";
import test from "node:test";
import { aggregateStatus, createRun } from "../src/run.ts";
import { NestedAttemptError, RollbackError } from "../src/errors.ts";
import { changed, planned, unchanged } from "../src/types.ts";

test("steps build nested reports, propagate statuses, time, and preserve errors", async () => {
  const { run, getReport } = createRun({ dryRun: false });
  const original = new Error("step failed");
  await run.step("parent", async () => {
    await run.step("changed child", async () => changed("updated"));
    await run.step("unchanged child", async () => unchanged("same"));
  });
  await run.step("planned", async () => planned("will update"));
  await assert.rejects(run.step("failure", async () => { throw original; }), (error) => error === original);
  const [parent, planning, failure] = getReport().steps;
  assert.equal(parent?.status, "changed");
  assert.equal(parent?.steps[0]?.message, "updated");
  assert.ok(Number.isFinite(parent?.duration));
  assert.equal(planning?.status, "planned");
  assert.equal(failure?.status, "failed");
  assert.equal(failure?.error, original);
});

test("concurrent child steps retain their shared parent", async () => {
  const { run, getReport } = createRun({ dryRun: false });
  await run.step("parent", async () => Promise.all([
    run.step("first", async () => changed("one")),
    run.step("second", async () => planned("two")),
  ]));
  assert.deepEqual(getReport().steps[0]?.steps.map(({ name }) => name).sort(), ["first", "second"]);
});

test("successful attempt skips undo and runs cleanups in LIFO order", async () => {
  const { run } = createRun({ dryRun: false });
  const order: string[] = [];
  await run.attempt(async () => {
    run.onUndo(async () => { order.push("undo"); }, async () => { order.push("cleanup 1"); });
    run.onUndo(async () => { order.push("undo"); }, async () => { order.push("cleanup 2"); });
  });
  assert.deepEqual(order, ["cleanup 2", "cleanup 1"]);
});

test("failed attempt runs undo LIFO, restores, and rethrows original error", async () => {
  const { run, getReport } = createRun({ dryRun: false });
  const order: string[] = [];
  const original = new Error("body");
  await assert.rejects(run.attempt(async () => {
    await run.step("one", async () => { run.onUndo(async () => { order.push("one"); }); });
    await run.step("two", async () => { run.onUndo(async () => { order.push("two"); }); });
    throw original;
  }, async () => {
    assert.deepEqual(getReport().rollbacks, []);
    order.push("restore");
  }), (error) => error === original);
  assert.deepEqual(order, ["two", "one", "restore"]);
  assert.deepEqual(getReport().rollbacks.map(({ step, ok }) => [step, ok]), [["two", true], ["one", true], ["restore", true]]);
});

test("undo failures do not stop rollback and produce RollbackError", async () => {
  const { run, getReport } = createRun({ dryRun: false });
  const original = new Error("body");
  const undoFailure = new Error("undo");
  const order: string[] = [];
  await assert.rejects(run.attempt(async () => {
    await run.step("one", async () => run.onUndo(async () => { order.push("one"); }));
    await run.step("two", async () => run.onUndo(async () => { order.push("two"); throw undoFailure; }));
    throw original;
  }, async () => { order.push("restore"); }), (error) => {
    assert.ok(error instanceof RollbackError);
    assert.equal(error.cause, original);
    assert.deepEqual(error.errors, [undoFailure]);
    return true;
  });
  assert.deepEqual(order, ["two", "one"]);
  assert.deepEqual(getReport().rollbacks.map(({ step, ok }) => [step, ok]), [["two", false], ["one", true]]);
});

test("failed attempt without undos skips restore", async () => {
  const { run } = createRun({ dryRun: false });
  const original = new Error("body");
  let restored = false;
  await assert.rejects(run.attempt(async () => { throw original; }, async () => { restored = true; }), (error) => error === original);
  assert.equal(restored, false);
});

test("restore failures are recorded in RollbackError", async () => {
  const { run, getReport } = createRun({ dryRun: false });
  const original = new Error("body");
  const restoreFailure = new Error("restore");
  await assert.rejects(run.attempt(async () => {
    run.onUndo(async () => undefined);
    throw original;
  }, async () => { throw restoreFailure; }), (error) => {
    assert.ok(error instanceof RollbackError);
    assert.equal(error.cause, original);
    assert.deepEqual(error.errors, [restoreFailure]);
    return true;
  });
  assert.deepEqual(getReport().rollbacks.map(({ step, ok }) => [step, ok]), [["undo", true], ["restore", false]]);
});

test("cleanup failures become warnings without masking success or body error", async () => {
  const { run, getReport } = createRun({ dryRun: false });
  const failure = new Error("cleanup");
  await run.attempt(async () => { run.onUndo(async () => undefined, async () => { throw failure; }); });
  const original = new Error("body");
  await assert.rejects(run.attempt(async () => {
    run.onUndo(async () => undefined, async () => { throw failure; });
    throw original;
  }), (error) => error === original);
  assert.deepEqual(getReport().warnings, ["Cleanup failed: cleanup", "Cleanup failed: cleanup"]);
});

test("nested attempts are rejected and inAttempt follows async scope", async () => {
  const { run } = createRun({ dryRun: false });
  assert.equal(run.inAttempt, false);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const background = (async () => { await gate; return run.inAttempt; })();
  await run.attempt(async () => {
    assert.equal(run.inAttempt, true);
    await assert.rejects(run.attempt(async () => undefined), NestedAttemptError);
    release();
    assert.equal(await background, false);
  });
  assert.equal(run.inAttempt, false);
});

test("onUndo outside attempts is ignored and dry-run skips rollback and cleanup", async () => {
  const { run, getReport } = createRun({ dryRun: true });
  let called = false;
  run.onUndo(async () => { called = true; }, async () => { called = true; });
  await assert.rejects(run.attempt(async () => {
    run.onUndo(async () => { called = true; }, async () => { called = true; });
    throw new Error("body");
  }, async () => { called = true; }));
  assert.equal(called, false);
  assert.deepEqual(getReport().rollbacks, []);
  assert.deepEqual(getReport().warnings, []);
});

test("logs reach the host callback and status aggregation honors priority", () => {
  const delivered: string[] = [];
  const { run, getReport } = createRun({ dryRun: false, onLog: (message) => delivered.push(message) });
  run.log("hello");
  assert.deepEqual(delivered, ["hello"]);
  assert.deepEqual(getReport().logs, ["hello"]);
  assert.equal(aggregateStatus([
    { name: "a", status: "planned", duration: 0, steps: [] },
    { name: "b", status: "failed", duration: 0, steps: [] },
  ]), "failed");
});
