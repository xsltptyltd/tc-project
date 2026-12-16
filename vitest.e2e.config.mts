// `npm run test:e2e`: the app, as a web page, driven in a headless Chrome against the
// local backend (mobile-app/e2e/). Needs the app's own install (`npm install` in
// mobile-app/) and a Chrome or Chromium (CHROME_PATH if it is somewhere unusual). Not part
// of `npm test`, which must run on Node alone. `npm run test:e2e:headed` does the same with
// windows you can watch.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['mobile-app/e2e/**/*.e2e.test.ts'],
    globalSetup: ['mobile-app/e2e/global-setup.ts'],
    // One Chrome, one test at a time: each has a backend and browser contexts of its own.
    fileParallelism: false,
    // Followed by eye (TC_E2E_HEADED=1), each action is slowed down: a test takes much longer.
    testTimeout: process.env.TC_E2E_HEADED ? 600_000 : 60_000,
    // Building the web page takes a while the first time.
    hookTimeout: 180_000,
  },
});
