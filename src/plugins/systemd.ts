import { changed, planned, unchanged } from "../types.ts";
import type { EnsureResult, EnsureServiceOptions, Language, UpdateServiceOptions } from "../types.ts";
import { detectLanguage } from "../i18n.ts";
import { plugin } from "../plugin.ts";

export const createSystemdPlugin = (lang: Language = detectLanguage()) => plugin((h, run) => ({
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
  async updateService(name: string, opts: UpdateServiceOptions): Promise<EnsureResult> {
    return run.step(`update service ${name}`, async () => {
      const { prepare, ready, enabled, sudo } = opts;
      const russian = lang === "ru";
      const systemctl = (action: string) => h.exec(["systemctl", action, "--", name], { sudo });
      const reload = () => h.exec(["systemctl", "daemon-reload"], { sudo });
      let initiallyActive = false;
      let reloadAttempted = false;
      let restartAttempted = false;
      let restoreEnablement = false;

      return run.attempt(async () => {
        if (run.dryRun) {
          await prepare();
          return planned(russian ? `обновление службы ${name}` : `update service ${name}`);
        }

        const state = await h.read(["systemctl", "show", "--property=LoadState,ActiveState", "--", name], { sudo, check: false });
        const properties = new Map(state.stdout.trim().split(/\r?\n/).map((line) => {
          const [key, value] = line.split("=", 2);
          return [key, value] as const;
        }));
        const loadState = properties.get("LoadState");
        const activeState = properties.get("ActiveState");
        const missing = loadState === "not-found" && activeState === "inactive";
        if (!missing && (state.code !== 0 || loadState !== "loaded" ||
            !["active", "inactive", "failed"].includes(activeState ?? ""))) {
          const message = russian ? `Не удалось определить состояние службы ${name}` : `Could not determine state of service ${name}`;
          throw new Error(`${message}: ${state.stderr.trim() || state.stdout.trim()}`);
        }
        initiallyActive = activeState === "active";

        let initiallyEnabled = false;
        if (enabled !== undefined && !missing) {
          const state = await h.read(["systemctl", "is-enabled", "--", name], { sudo, check: false });
          const value = state.stdout.trim();
          initiallyEnabled = value === "enabled" && state.code === 0;
          if (!initiallyEnabled && value !== "disabled") {
            const message = russian ? `Не удалось определить автозапуск службы ${name}` : `Could not determine boot enablement of service ${name}`;
            throw new Error(`${message}: ${value || state.stderr.trim()}`);
          }
        }

        await prepare();
        // Register after file changes so the new service stops before its unit is removed.
        run.onUndo(async () => {
          if (restartAttempted && !initiallyActive) await systemctl("stop");
        });
        reloadAttempted = true;
        await reload();
        restartAttempted = true;
        await systemctl("restart");
        await ready?.();

        if (enabled === true && !initiallyEnabled) {
          run.onUndo(() => systemctl("disable"));
          await systemctl("enable");
        } else if (enabled === false && initiallyEnabled) {
          restoreEnablement = true;
          await systemctl("disable");
        }
        return changed(russian ? `служба ${name} обновлена` : `updated service ${name}`);
      }, async () => {
        if (!reloadAttempted) return;
        await reload();
        if (restartAttempted && initiallyActive) await systemctl("restart");
        if (restoreEnablement) await systemctl("enable");
      });
    });
  },
}));

