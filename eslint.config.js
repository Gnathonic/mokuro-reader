import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import svelte from 'eslint-plugin-svelte';
import svelteParser from 'svelte-eslint-parser';
import prettier from 'eslint-config-prettier';

/** @type {import('eslint').Linter.Config[]} */
export default [
  js.configs.recommended,
  // ESLint 10 added these to js.configs.recommended. Both stay off so the
  // major bump changes no lint verdicts; adopting them is a separate cleanup.
  // no-useless-assignment does not understand Svelte runes — it flags writes
  // to `$bindable` props (QuickAccess `open = false`), which reach the parent.
  {
    rules: {
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off'
    }
  },
  {
    files: ['**/*.{js,mjs,cjs,ts,mts}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        sourceType: 'module',
        ecmaVersion: 2022
      }
    },
    plugins: {
      '@typescript-eslint': tsPlugin
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      'no-undef': 'off', // TypeScript handles this better
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/no-explicit-any': 'warn'
    }
  },
  {
    files: ['**/*.svelte'],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: tsParser,
        sourceType: 'module',
        ecmaVersion: 2022,
        extraFileExtensions: ['.svelte']
      }
    },
    plugins: {
      svelte,
      '@typescript-eslint': tsPlugin
    },
    rules: {
      ...svelte.configs.recommended.rules,
      'no-undef': 'off', // TypeScript handles this better
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/no-explicit-any': 'warn'
    }
  },
  // Service worker (plain JS, not TypeScript)
  {
    files: ['**/service-worker.js'],
    rules: {
      'no-undef': 'off'
    }
  },
  // Allow any and unused vars in test files
  {
    files: ['**/__mocks__/**/*.ts', '**/*.test.ts', '**/*.spec.ts', '**/test-setup.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off'
    }
  },
  prettier,
  {
    ignores: [
      'build/',
      'coverage/',
      '.svelte-kit/',
      '.vercel/',
      'dist/',
      'node_modules/',
      '**/*.cjs',
      '.eslintrc.cjs',
      // Published by mokuro-bunko, vendored and checked by scripts/vendor-bunko-web.mjs.
      'src/lib/browser-ocr/bunko-web/'
    ]
  }
];
