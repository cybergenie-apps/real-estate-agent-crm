import { existsSync, readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";

export const demoDatabaseRole = "sales_crm_local";
export const demoProfilePath = ".env.local";

/** @returns {Record<string, string>} */
export function readDemoFile() {
  return existsSync(demoProfilePath) ? parseEnv(readFileSync(demoProfilePath, "utf8")) : {};
}

/** @param {string} hostname */
export function isLocal(hostname) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

/** @param {string | undefined} value @param {string[]} protocols */
export function localUrl(value, protocols) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return isLocal(url.hostname) && protocols.includes(url.protocol) ? url : undefined;
  } catch { return undefined; }
}

/** @param {Record<string, string | undefined>} environment */
export function demoEndpoints(environment) {
  const app = localUrl(environment.APP_URL, ["http:"]);
  const auth = localUrl(environment.NEXT_PUBLIC_SUPABASE_URL, ["http:", "https:"]);
  const db = localUrl(environment.DATABASE_URL, ["postgres:", "postgresql:"]);
  if (!app?.port || !auth?.port || !db?.port || db.username !== demoDatabaseRole ||
      app.origin !== environment.APP_URL || auth.origin !== environment.NEXT_PUBLIC_SUPABASE_URL) return undefined;
  return { app, auth, db };
}

const fixtureKeys = [
  "EMAIL_MODE", "APP_URL", "DATABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "GOOGLE_SIGN_IN_ENABLED", "EMAIL_TRACKING_ENABLED", "EMAIL_TEST_RECIPIENTS", "APP_LINK_SECRET", "CRON_SECRET",
  "RESEND_WEBHOOK_SECRET", "REAL_ESTATE_CRM_DEMO_STACK",
];
const liveMailKeys = ["EMAIL_FROM", "RESEND_API_KEY", "RESEND_RECEIVING_API_KEY", "RESEND_INBOUND_DOMAIN"];

/** @param {Record<string, string>} fixture @param {Record<string, string | undefined>} effective */
export function requireDemoEnvironment(fixture, effective) {
  if (fixture.EMAIL_MODE !== "demo" || fixture.GOOGLE_SIGN_IN_ENABLED !== "false" ||
      fixture.EMAIL_TRACKING_ENABLED !== "false" || !demoEndpoints(fixture) ||
      !/^[a-f0-9]{64}$/.test(fixture.REAL_ESTATE_CRM_DEMO_STACK ?? "") || fixtureKeys.some((key) => !fixture[key])) {
    throw new Error("Run npm run demo:setup to generate a verified loopback demo profile in .env.local.");
  }
  for (const key of fixtureKeys) {
    if (effective[key] !== fixture[key]) throw new Error(key + " does not match the demo profile in .env.local.");
  }
  for (const key of liveMailKeys) {
    if (effective[key]?.trim()) throw new Error("Unset " + key + " before running the demo.");
  }
  return Object.fromEntries([...fixtureKeys.map((key) => [key, fixture[key]]), ...liveMailKeys.map((key) => [key, ""])]);
}

export function demoProfileForTests() {
  const fixture = readDemoFile();
  return requireDemoEnvironment(fixture, { ...fixture, ...process.env });
}

/** @param {string} origin @param {string[]} args @param {string} [defaultPort] */
export function demoServerArgs(origin, args, defaultPort) {
  const app = new URL(origin);
  const hostname = app.hostname === "[::1]" ? "::1" : app.hostname;
  const { values, positionals } = parseArgs({
    args, strict: false, allowPositionals: true,
    options: { hostname: { type: "string", short: "H" }, port: { type: "string", short: "p" } },
  });
  if (positionals.length || args.includes("--")) throw new Error("Start the demo from its own checkout.");
  if ((values.hostname ?? hostname) !== hostname) throw new Error("The demo must bind to the loopback address in .env.local.");
  if ((values.port ?? defaultPort ?? app.port) !== app.port) throw new Error("The demo must use the port in .env.local.");
  return [
    ...args,
    ...(values.hostname ? [] : ["--hostname", hostname]),
    ...(values.port ? [] : ["--port", app.port]),
  ];
}
