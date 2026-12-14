import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: [".output/", ".wxt/", "e2e/dapp/dist/", "e2e/fixtures/token.ts"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  reactHooks.configs.flat.recommended,
  {
    languageOptions: {
      globals: { ...globals.browser },
    },
    rules: {
      // Extension pages must never build code from strings.
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // A promise that no one awaits or catches hides its failure. Handle its
    // errors where it starts, and mark one that cannot fail with `void`.
    files: ["**/*.{ts,tsx}"],
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      // An async event handler's rejection has no one to catch it.
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    // Keys, RPC and storage stay in the background. Other contexts reach it
    // only through the typed message API, never by importing its modules.
    files: ["src/ui/**", "src/shared/**", "src/entrypoints/**"],
    ignores: ["src/entrypoints/background.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^@/|/)background(/|$)",
              message:
                "Call the background through callWallet (src/shared/wallet.ts).",
            },
          ],
        },
      ],
    },
  },
);
