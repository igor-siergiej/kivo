import oxfmt from '@imapps/oxc-config/oxfmt';
import oxlint from '@imapps/oxc-config/oxlint';
import { defineConfig } from 'vite-plus';

// Vite+ config: lint (Oxlint), format (Oxfmt) and staged-file checks. Presets come from @imapps/oxc-config.
export default defineConfig({
    lint: {
        ...oxlint,
        ignorePatterns: [...(oxlint.ignorePatterns ?? []), '**/.github/workflows-utils/**'],
    },
    // Code and JSON only: docs, YAML and the generated CHANGELOG.md stay as written.
    fmt: {
        ...oxfmt,
        ignorePatterns: [
            ...(oxfmt.ignorePatterns ?? []),
            '**/*.md',
            '**/*.{yml,yaml}',
            '**/.github/workflows-utils/**',
        ],
    },
    staged: {
        '*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json}': 'vp check --fix --no-error-on-unmatched-pattern',
    },
});
