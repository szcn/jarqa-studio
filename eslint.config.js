import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '.tools/**',
      'storage/**',
      'test-results/**',
      'playwright-report/**',
      '**/routeTree.gen.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      'no-console': ['error', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    files: ['apps/server/**/*.ts', 'tests/**/*.ts', '*.{js,ts}', 'packages/**/*.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    // Hedef uygulamanın tarayıcıda çalışan betiği.
    files: ['tests/fixtures/target-app/public/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // Sunucu ve test çıktısı için konsol serbest: giriş noktası ve E2E yardımcıları.
    files: ['apps/server/src/main.ts', 'tests/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
);
