import assert from "node:assert/strict";
import test from "node:test";
import { RollbackError } from "../src/errors.ts";
import { formatDuration, formatError, formatReport } from "../src/report.ts";
import type { Report } from "../src/types.ts";

const report: Report = {
  dryRun: true,
  ok: false,
  duration: 1234,
  hosts: [
    {
      host: "alpha",
      status: "planned",
      duration: 1000,
      steps: [
        {
          name: "configure",
          status: "planned",
          message: "Configuration planned",
          duration: 200,
          steps: [
            {
              name: "write file",
              status: "changed",
              duration: 42,
              steps: [],
            },
          ],
        },
      ],
      rollbacks: [
        { step: "write file", ok: true },
        { step: "restart", ok: false, error: new Error("connection lost") },
      ],
      warnings: ["Service was already stopped"],
    },
    {
      host: "beta",
      status: "failed",
      duration: 234,
      steps: [
        {
          name: "deploy",
          status: "failed",
          duration: 234,
          error: new Error("deployment failed"),
          steps: [],
        },
      ],
      rollbacks: [],
      warnings: [],
      error: new Error("host unavailable"),
    },
  ],
};

test("formatDuration uses milliseconds and seconds", () => {
  assert.equal(formatDuration(42), "42ms");
  assert.equal(formatDuration(1000), "1.00s");
  assert.equal(formatDuration(1234), "1.23s");
});

test("formatReport renders localized English dry-run details", () => {
  assert.equal(formatReport(report, "en"), [
    "Mizar report (dry-run, 1.23s)",
    "Host alpha: planned (1.00s)",
    "  - [planned] configure: Configuration planned (200ms)",
    "    - [changed] write file (42ms)",
    "Rollback failed:",
    "  - rolled back write file",
    "  - rollback failed for restart: connection lost",
    "Warnings:",
    "  - Service was already stopped",
    "Host beta: failed (234ms)",
    "  - [failed] deploy: deployment failed (234ms)",
    "  Error: host unavailable",
    "Summary: 1/2 hosts ok (1.23s)",
  ].join("\n"));
});

test("formatReport renders Russian apply details", () => {
  const applyReport = { ...report, dryRun: false };
  const output = formatReport(applyReport, "ru");
  assert.match(output, /^Отчёт Mizar \(применение, 1\.23s\)/);
  assert.match(output, /Хост alpha: запланировано \(1\.00s\)/);
  assert.match(output, /Ошибка отката:\n  - откачен шаг write file/);
  assert.match(output, /ошибка отката шага restart: connection lost/);
  assert.match(output, /Предупреждения:\n  - Service was already stopped/);
  assert.match(output, /Итого: 1\/2 хостов успешно \(1\.23s\)$/);
});

test("formatReport labels successful rollbacks and omits the section when empty", () => {
  const failedHost = report.hosts[1];
  assert.ok(failedHost);
  const successfulReport: Report = {
    ...report,
    hosts: [{ ...failedHost, rollbacks: [{ step: "restore", ok: true }] }],
  };
  const output = formatReport(successfulReport, "en");
  assert.match(output, /Rollback succeeded:\n  - rolled back restore/);
  assert.match(output, /Host beta: failed/);
  assert.match(output, /Summary: 0\/1 hosts ok/);

  const noRollbackReport: Report = {
    ...report,
    hosts: [{ ...failedHost, rollbacks: [] }],
  };
  assert.doesNotMatch(formatReport(noRollbackReport, "en"), /Rollback (?:succeeded|failed):/);
});

test("formatError includes rollback causes and stringifies other values", () => {
  const rollbackError = new RollbackError(new Error("original failure"), [new Error("undo failure")]);
  assert.equal(formatError(rollbackError), "Rollback failed with 1 error(s) after: original failure");
  assert.equal(
    formatError(new RollbackError(new Error("underlying failure"), [], "rollback could not finish")),
    "rollback could not finish (cause: underlying failure)",
  );
  assert.equal(formatError("unexpected"), "unexpected");
});
