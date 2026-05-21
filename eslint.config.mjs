import js from '@eslint/js';
import globals from 'globals';
import html from 'eslint-plugin-html';

export default [
  {
    ignores: ['node_modules/**', 'bin/**', 'pkg/**', 'local_stores/**', 'pushpin-logs/**'],
  },
  js.configs.recommended,
  {
    files: ['src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      // Fastly Compute exposes the same web-platform globals as a browser
      // (fetch, Request, Response, URL, console, …); no Node-only globals.
      globals: { ...globals.browser },
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // Inline <script> blocks in HTML are extracted and linted as browser code.
    files: ['src/**/*.html'],
    plugins: { html },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Inline onclick="fn()" handlers are invisible to ESLint, so every
      // event handler defined in the <script> block looks unused. Disable
      // the rule here rather than littering the code with eslint-disable
      // comments.
      'no-unused-vars': 'off',
    },
  },
  {
    files: ['test/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
        describe: 'readonly',
        it: 'readonly',
        expect: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        vi: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
];
