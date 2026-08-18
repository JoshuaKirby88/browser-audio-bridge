import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist",
      "node_modules",
      ".artifacts",
      "fixtures/speaking-site/uploads",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["fixtures/**/*.js", "scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        navigator: "readonly",
        MediaRecorder: "readonly",
        fetch: "readonly",
        Audio: "readonly",
        Blob: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        process: "readonly",
      },
    },
  },
);
