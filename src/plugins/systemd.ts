import { changed, planned, unchanged } from "../types.ts";
import type { EnsureResult, EnsureServiceOptions } from "../types.ts";
import { plugin } from "../plugin.ts";

export const systemdPlugin = plugin((h, run) => ({
  async ensureService(name: string, opts: EnsureServiceOptions): Promise<EnsureResult> {
    return run.step(`service ${name}`, async () => {
      const { running, enabled, sudo } = opts;
      if (running === undefined && enabled === undefined) {
        return unchanged(`service ${name} no changes requested`);
      }
      const actions: string[] = [];
      if (running !== undefined) {
        const activeRes = await h.read(["systemctl", "is-active", "--", name], { sudo, check: false });
        const isRunning = activeRes.code === 0 && activeRes.stdout.trim() === "active";
        if (running && !isRunning) actions.push("start");
        if (!running && isRunning) actions.push("stop");
      }
      if (enabled !== undefined) {
        const enabledRes = await h.read(["systemctl", "is-enabled", "--", name], { sudo, check: false });
        const state = enabledRes.stdout.trim();
        const isEnabled = enabledRes.code === 0 && state === "enabled";
        if (enabled && !isEnabled) actions.push("enable");
        if (!enabled && isEnabled) actions.push("disable");
      }
      if (actions.length === 0) return unchanged(`service ${name} up to date`);
      if (run.dryRun) return planned(`${actions.join(", ")} ${name}`);
      for (const action of actions) await h.exec(["systemctl", action, "--", name], { sudo });
      return changed(`${actions.join(", ")} ${name}`);
    });
  },
}));
