import { PluginConflictError } from "./errors.ts";
import type { BaseHost, Host, MergePlugins, Plugin, PluginMethods, Run } from "./types.ts";

export function plugin<M extends PluginMethods>(make: (h: Host, run: Run) => M): Plugin<M> {
  return { kind: "mizar.plugin", make };
}

export function attachPlugins<P extends readonly Plugin[]>(
  baseHost: BaseHost,
  run: Run,
  builtins: readonly Plugin[],
  userPlugins: P,
): Host & MergePlugins<P> {
  const host = { ...baseHost } as Host;
  const defined = new Set(Object.keys(baseHost));
  for (const current of [...builtins, ...userPlugins]) {
    const methods = current.make(host, run);
    for (const [key, method] of Object.entries(methods)) {
      if (defined.has(key)) throw new PluginConflictError(key);
      Object.assign(host, { [key]: method });
      defined.add(key);
    }
  }
  return host as Host & MergePlugins<P>;
}
