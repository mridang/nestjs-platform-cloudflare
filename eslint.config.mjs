import { fileURLToPath } from 'node:url';
import { includeIgnoreFile } from '@eslint/compat';
import mridangPlugin from '@mridang/eslint-defaults';

export default [
  includeIgnoreFile(fileURLToPath(new URL('.gitignore', import.meta.url))),
  ...mridangPlugin.configs.recommended,
  {
    // Large data or adapter file kept as one module.
    files: ['src/adapters/cloudflare-adapter.ts'],
    rules: { 'sonarjs/max-lines': 'off' },
  },
  {
    // sonarjs 4.2.3 applies this test-only rule to every file.
    files: [
      'eslint.config.mjs',
      '*.config.{mjs,ts}',
      'src/**',
      'test/setup.ts',
      'test/teardown.ts',
    ],
    rules: { 'sonarjs/no-empty-test-file': 'off' },
  },
];
