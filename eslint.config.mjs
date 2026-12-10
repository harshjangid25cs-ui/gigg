import nextConfig from "eslint-config-next";
import globals from "globals";

const eslintConfig = [
  ...nextConfig,
  {
    ignores: [
      ".next/**",
      "node_modules/**",
      "wa-worker/node_modules/**",
      "wa-worker/data/**",
      "dist/**",
      "coverage/**",
      "playwright-report/**",
      "test-results/**",
      // Standalone Neon CLI configuration file, managed by neon CLI and typed via @neon/config
      "neon.ts",
    ],
  },
  {
    files: ["scripts/**/*.mjs", "scripts/**/*.js", "wa-worker/src/**/*.js", "wa-worker/ecosystem.config.cjs", "*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
  },
];

export default eslintConfig;
