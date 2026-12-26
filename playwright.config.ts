import { defineConfig, devices } from "@playwright/test";
import { demoProfileForTests } from "./lib/demo-profile.mjs";

const { origin, port, hostname } = new URL(demoProfileForTests().APP_URL);
if (process.env.REAL_ESTATE_CRM_PORT && process.env.REAL_ESTATE_CRM_PORT !== port) {
  throw new Error("REAL_ESTATE_CRM_PORT does not match the demo profile in .env.local.");
}
const server = process.env.PLAYWRIGHT_PRODUCTION === "1" ? "start" : "dev";

export default defineConfig({
  testDir: "./tests", testMatch: "**/*.spec.ts", fullyParallel: false, workers: 1, retries: 0,
  timeout: 55_000, expect: { timeout: 10_000 },
  use: {
    ...devices["Desktop Chrome"], baseURL: origin, viewport: { width: 1440, height: 920 },
    actionTimeout: 25_000, navigationTimeout: 45_000,
    launchOptions: { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH },
    channel: process.env.PLAYWRIGHT_CHROME === "1" ? "chrome" : undefined, trace: "retain-on-failure", screenshot: "only-on-failure",
  },
  webServer: {
    command: "npm run " + server + " -- --hostname " + hostname + " --port " + port,
    url: origin + "/sign-in", reuseExistingServer: false, timeout: 120_000,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  },
});
