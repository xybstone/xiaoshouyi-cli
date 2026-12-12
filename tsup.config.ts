import { defineConfig } from "tsup";

const commands = ["src/cli.ts", "src/mcp-server.ts", "src/mcp-http-server.ts"];
export default defineConfig({
  entry: [...commands, "src/cli-main.ts", "src/cli-session.ts", "src/auth/neocrm-worker.mjs"],
  format: ["esm"],
  target: "node22",
  dts: { entry: commands },
  clean: true,
  sourcemap: true,
  shims: false,
  treeshake: true,
  splitting: false,
  banner: {
    js: "#!/usr/bin/env node",
  },
});
