/**
 * Measures how well the contracts tests detect changes to the shared runtime schemas.
 * The sandbox stays two levels below the workspace so Vitest can load the shared test guards.
 * @see https://stryker-mutator.io/docs/stryker-js/configuration/
 */
export default {
  plugins: [import.meta.resolve("@stryker-mutator/vitest-runner")],
  testRunner: "vitest",
  vitest: { configFile: "vitest.config.ts" },
  mutate: ["src/**/*.ts", "!src/**/*.d.ts"],
  tempDirName: "../../.stryker-tmp",
  // The sandbox preserves the package's depth, so its tsconfig extends the workspace base as-is.
  tsconfigFile: "../../tsconfig.base.json",
  disableTypeChecks: false,
  ignorePatterns: ["dist", "reports/mutation", ".env", ".env.*"],
  coverageAnalysis: "perTest",
  concurrency: 4,
  incremental: true,
  incrementalFile: "reports/mutation/incremental.json",
  reporters: ["progress", "clear-text", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
};
