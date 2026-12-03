import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "off",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/ban-ts-comment": "warn",
      "@typescript-eslint/prefer-as-const": "error",
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    files: ["**/*.{js,jsx,mjs,ts,tsx,mts,cts}"],
    rules: {
      "react-hooks/exhaustive-deps": "warn",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/purity": "off",
      "react/no-unescaped-entities": "off",
      "react/display-name": "off",
      "react/prop-types": "off",
      "@next/next/no-img-element": "off",
      "@next/next/no-html-link-for-pages": "error",
      "prefer-const": "off",
      "no-debugger": "error",
      "no-unreachable": "error",
      "no-redeclare": "error",
      "no-fallthrough": "error",
      "no-case-declarations": "error",
      "no-irregular-whitespace": "error",
      "no-empty": ["warn", { allowEmptyCatch: true }],
      "no-useless-escape": "warn",
      "no-console": "off",
    },
  },
  {
    files: ["**/*.{js,cjs,mjs,ts,tsx}"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "out/**",
      "build/**",
      "next-env.d.ts",
      "examples/**",
      "skills",
      "ecosystem.config.cjs",
      "scripts/**/*.cjs",
      "scripts/**/*.js",
      "tests/**/*.cjs",
      // Archived reference implementations and agent transcripts are documentation,
      // not application code — minified vendor JS there is not ours to fix.
      "docs/archive/**",
      // Third-party Basis Universal transcoder copied verbatim from three — not ours to lint.
      "public/avatar/basis_transcoder.js",
      "src/lib/db-runtime.js",
      "scripts/secdept-preview-verify.mjs",
      "scripts/generate-mysql-migration.mjs",
      "scripts/generate-parity-repair-migration.mjs",
      "scripts/generate-schema-metadata.mjs",
    ],
  },
];

export default eslintConfig;