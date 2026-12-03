// `npm run test:s3`: the tests that need a local S3 (design/DECISIONS.md D25). They start
// S3Proxy themselves — a Java process — from the jar `npm run s3:download` fetches, and
// fail, saying so, if they cannot.
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/*.s3.test.ts'],
    exclude: [...configDefaults.exclude, 'mobile-app/**'],
    // Java takes a few seconds to start.
    hookTimeout: 120_000,
  },
});
