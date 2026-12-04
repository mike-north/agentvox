/**
 * Measures mutation detection in the bridge and in browser modules exercised by Node tests.
 * The sandbox stays two levels below the workspace so Vitest can load the shared test guards.
 * @see https://stryker-mutator.io/docs/stryker-js/configuration/
 */
export default {
  plugins: [import.meta.resolve("@stryker-mutator/vitest-runner")],
  testRunner: "vitest",
  // The private-socket suite sets process.umask(), which worker threads cannot do.
  vitest: { configFile: "vitest.config.ts", pool: "forks" },
  mutate: [
    "src/**/*.ts",
    "!src/**/*.d.ts",
    "!src/bridge/agent-adapter.ts",
    "!src/claude/bound-session.ts",
    "!src/claude/events.ts",
    "!src/observability/events.ts",
    "!src/web/microphone-problem.ts",
    "!src/web/voice-state.ts",
    "!src/web/main.ts",
    "!src/web/dom.ts",
  ],
  tempDirName: "../../.stryker-tmp",
  // The sandbox preserves the package's depth, so its tsconfig extends the workspace base as-is.
  tsconfigFile: "../../tsconfig.base.json",
  disableTypeChecks: false,
  ignorePatterns: [
    // The call loop's own tests; its harness and scenarios stay, because unit tests import them.
    "test/e2e",
    // This suite launches the Claude plugin engine using fixtures outside the package.
    "test/http/say-notices.test.ts",
    // The packaging UAT needs a prebuilt dist outside the source sandbox.
    "test/package/packed.test.ts",
    // This fixture relies on writeFile's 0644 mode retaining a group or other read bit.
    ...((process.umask() & 0o044) === 0o044 ? ["test/cli/doctor-config.test.ts"] : []),
    "reports/mutation",
    ".env",
    ".env.*",
  ],
  coverageAnalysis: "perTest",
  concurrency: 4,
  incremental: true,
  incrementalFile: "reports/mutation/incremental.json",
  reporters: ["progress", "clear-text", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
};
