import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { demoServerArgs, readDemoFile, requireDemoEnvironment } from "../lib/demo-profile.mjs";
import { verifyDemoStack } from "../lib/demo-stack.mjs";

const [mode, ...args] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const nextRequire = createRequire(require.resolve("next/package.json"));
const { loadEnvConfig } = nextRequire("@next/env");
const inherited = { ...process.env };
const fixture = readDemoFile();
const { combinedEnv } = loadEnvConfig(process.cwd(), mode === "dev");

const demo = fixture.EMAIL_MODE === "demo" || fixture.REAL_ESTATE_CRM_DEMO_STACK ||
  combinedEnv.EMAIL_MODE === "demo" || combinedEnv.REAL_ESTATE_CRM_DEMO_STACK;
const verified = demo ? requireDemoEnvironment(fixture, combinedEnv) : null;
const nextArgs = verified ? demoServerArgs(verified.APP_URL, args, inherited.PORT) : args;
if (verified) verifyDemoStack(verified);

// Keep the verified endpoints fixed even when Next reloads dotenv files in development.
const next = spawnSync(process.execPath, [require.resolve("next/dist/bin/next"), mode, ...nextArgs], {
  stdio: "inherit", env: { ...inherited, ...verified },
});
if (next.error) throw next.error;
process.exitCode = next.status ?? 1;
