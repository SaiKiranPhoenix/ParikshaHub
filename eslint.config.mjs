import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/.tsc-out/**',
      '**/coverage/**',
      '**/*.d.ts'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked.map((cfg) => ({
    ...cfg,
    files: ['**/*.ts', '**/*.tsx'],
    ignores: ['**/test/**', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', 'vitest.config.ts', '**/vite.config.ts']
  })),
  ...tseslint.configs.recommended.map((cfg) => ({
    ...cfg,
    files: ['**/test/**/*.ts', '**/test/**/*.tsx', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', 'vitest.config.ts', '**/vite.config.ts']
  })),
  {
    files: ['**/test/**/*.ts', '**/test/**/*.tsx', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date']",
          message:
            'Direct `new Date()` is forbidden outside @parikshahub/clock. Use VirtualClock.'
        },
        {
          selector:
            "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message:
            'Direct `Date.now()` is forbidden outside @parikshahub/clock. Use VirtualClock.'
        }
      ]
    }
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    ignores: ['**/test/**', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', 'vitest.config.ts', '**/vite.config.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' }
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } }
      ],
      // Section 0 rule 10 & REPO-04: Ban direct wall-clock access outside @parikshahub/clock
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date']",
          message:
            'Direct `new Date()` is forbidden outside @parikshahub/clock. Inject `Clock` and use `clock.now()`.'
        },
        {
          selector:
            "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message:
            'Direct `Date.now()` is forbidden outside @parikshahub/clock. Inject `Clock` and use `clock.nowMs()`.'
        }
      ]
    }
  },
  {
    files: ['tools/parikshahub_loadtest/**/*.js'],
    languageOptions: {
      globals: {
        __ENV: 'readonly',
        __VU: 'readonly',
        __ITER: 'readonly'
      }
    }
  },
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly'
      }
    }
  },
  {
    files: ['packages/@parikshahub/clock/**/*.ts'],
    rules: {
      'no-restricted-syntax': 'off'
    }
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-explicit-any': 'off'
    }
  },
  prettier
);
