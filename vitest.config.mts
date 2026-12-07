// `npm test`: everything that runs on Node alone — no process to start, no other install.
//
// Not here:
// - mobile-app/: it has its own install (Expo), which the tests here must not need. What
//   in it can be tested without a phone lives in tc-client, and is tested there.
// - mobile-app/e2e/: the app in a browser — `npm run test:e2e` (vitest.e2e.config.mts).
// - *.s3.test.ts: they start a local S3, a Java process — `npm run test:s3`
//   (vitest.s3.config.mts).
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'mobile-app/**', '**/*.s3.test.ts'],
  },
});
