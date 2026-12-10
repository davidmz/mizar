import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: { index: "src/index.ts" },
    format: ["esm"],
    platform: "node",
    target: "node24",
    dts: true,
    clean: true,
    fixedExtension: false,
  },
  {
    entry: { cli: "src/cli.ts" },
    format: ["esm"],
    platform: "node",
    target: "node24",
    dts: false,
    clean: false,
    fixedExtension: false,
    outputOptions: {
      banner: "#!/usr/bin/env node",
    },
  },
]);
