// Workspace lint configuration: strict type-aware rules for every TypeScript package.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // packages/plugin/hooks is a Claude Code hooks module typed by the engine's own declarations
  // (laid in .claude-plugin/types when the plugin loads); `claude plugin validate` checks it.
  { ignores: ["**/dist/**", "**/node_modules/**", "scratch/**", "**/*.js", "**/*.mjs", "packages/plugin/**"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
);
