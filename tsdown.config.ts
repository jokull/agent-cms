import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/lib.ts"],
  format: "esm",
  dts: true,
  clean: true,
  copy: [{ from: "node_modules/@effect/sql-d1/LICENSE", to: "dist", rename: "LICENSE.sql-d1" }],
  deps: {
    // Inline the workspace DAST constants and the D1 adapter. Otherwise npm can
    // resolve the adapter's Effect peer to a different version than the CMS uses.
    alwaysBundle: ["@agent-cms/dast", "@effect/sql-d1"],
    onlyBundle: false,
  },
});
