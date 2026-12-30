import { defineConfig } from "@playwright/test";
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "line",
  use: {
    headless: true,
  },
});
