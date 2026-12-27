import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { demoDatabaseRole, demoProfilePath, localUrl, readDemoFile } from "../lib/demo-profile.mjs";
import { demoStack, demoTargetMatches, ownershipError } from "../lib/demo-stack.mjs";

const appPort = process.env.REAL_ESTATE_CRM_PORT || "4374";
if (!/^[1-9]\d{3,4}$/.test(appPort) || Number(appPort) > 65535) {
  throw new Error("Set REAL_ESTATE_CRM_PORT to a valid local port.");
}

const previous = readDemoFile();
const previousApi = localUrl(previous.NEXT_PUBLIC_SUPABASE_URL, ["http:", "https:"]);
const previousDb = localUrl(previous.DATABASE_URL, ["postgres:", "postgresql:"]);
if (Object.keys(previous).length && (previous.EMAIL_MODE !== "demo" || !previousApi ||
    previousDb?.username !== demoDatabaseRole || !/^[a-f0-9]{64}$/.test(previousDb.password))) {
  throw new Error("Move the existing non-demo .env.local before creating a local demo.");
}

const { checkout, cliWorkdir, localEnvironment, cli, getState, volumeReceipt, stackWorkdir, hasRemainingResources, lock } =
  demoStack(process.env.REAL_ESTATE_CRM_SUPABASE_WORKDIR || ".");

async function verifyLogin(target) {
  if (!demoTargetMatches(previous, target)) throw new Error(ownershipError);
  const login = postgres(previousDb.toString(), { max: 1, connect_timeout: 5 });
  try {
    const [result] = await login`select current_user`;
    if (result?.current_user !== demoDatabaseRole) throw new Error(ownershipError);
  } catch {
    throw new Error(ownershipError);
  } finally {
    await login.end();
  }
}

async function setup() {
  const reset = process.argv.includes("--reset");
  const receipt = volumeReceipt();
  const runningWorkdir = stackWorkdir();
  const owned = !!receipt && previous.REAL_ESTATE_CRM_DEMO_STACK === receipt;
  // A legacy profile can only be adopted against the checkout’s own running Supabase project.
  const legacy = !reset && !previous.REAL_ESTATE_CRM_DEMO_STACK && !!previousDb &&
    cliWorkdir === checkout && runningWorkdir === checkout;
  if ((runningWorkdir !== null && runningWorkdir !== cliWorkdir) ||
      (!owned && !legacy && (receipt || runningWorkdir !== null || hasRemainingResources()))) throw new Error(ownershipError);
  if (reset && !owned) throw new Error("Run demo:setup to verify the local demo before resetting it.");
  if (previousDb && !owned && !legacy) {
    throw new Error("This checkout already has a demo profile. Use a separate checkout for a separate stack.");
  }

  console.log("Starting the isolated local Supabase project…");
  if (!cli(["status", "-o", "json"], true)) {
    if (legacy) throw new Error(ownershipError);
    cli(["start", "--exclude", "studio,imgproxy,postgres-meta,realtime,edge-runtime,logflare,vector,supavisor"]);
  }
  const target = getState();
  if (owned || legacy) await verifyLogin(target);
  cli(reset ? ["db", "reset", "--local"] : ["migration", "up", "--local"]);
  const { api, db, admin, publishable } = getState();
  const stack = volumeReceipt();
  if (!stack) throw new Error(ownershipError);

  const dbPassword = previousDb?.password || randomBytes(32).toString("hex");
  const sql = postgres(db.toString(), { max: 1 });
  try {
    await sql.begin(async (client) => {
      await client`select pg_advisory_xact_lock(218414907)`;
      const [local] = await client`select 1 from pg_roles where rolname = 'sales_crm_local'`;
      if (!local) await client`create role sales_crm_local login in role sales_crm_access`;
      // Only generated or previously validated hex is inserted into this DDL literal.
      await client.unsafe("alter role sales_crm_local password '" + dbPassword + "'");
    });
  } finally { await sql.end(); }

  db.username = demoDatabaseRole;
  db.password = dbPassword;
  const secret = () => randomBytes(32).toString("hex");
  const environment = {
    APP_URL: "http://127.0.0.1:" + appPort,
    NEXT_PUBLIC_SUPABASE_URL: api.origin,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: publishable,
    DATABASE_URL: db.toString(),
    GOOGLE_SIGN_IN_ENABLED: "false",
    APP_LINK_SECRET: previous.APP_LINK_SECRET || secret(),
    CRON_SECRET: previous.CRON_SECRET || secret(),
    EMAIL_MODE: "demo",
    EMAIL_TEST_RECIPIENTS: "qa@cedar.example",
    RESEND_WEBHOOK_SECRET: previous.RESEND_WEBHOOK_SECRET || "whsec_" + randomBytes(32).toString("base64"),
    EMAIL_TRACKING_ENABLED: "false",
    REAL_ESTATE_CRM_DEMO_STACK: stack,
    REAL_ESTATE_CRM_DEMO_WORKDIR: Buffer.from(cliWorkdir).toString("base64url"),
  };
  const pending = demoProfilePath + "." + randomBytes(8).toString("hex");
  try {
    writeFileSync(pending, Object.entries(environment).map(([name, value]) => name + "=" + value).join("\n") + "\n",
      { flag: "wx", mode: 0o600 });
    renameSync(pending, demoProfilePath);
  } finally { rmSync(pending, { force: true }); }

  const seed = spawnSync(process.execPath, ["--import", "tsx", "scripts/seed.ts"], {
    stdio: "inherit", env: { ...localEnvironment, ...environment, SUPABASE_LOCAL_ADMIN_KEY: admin },
  });
  if (seed.status !== 0) process.exitCode = seed.status ?? 1;
  else console.log("Demo ready at " + environment.APP_URL + " after starting the app.");
}

try {
  mkdirSync(lock, { mode: 0o700 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  throw new Error("Demo setup already holds the local lock " + lock + ". Remove it only after confirming setup has stopped.");
}
try { await setup(); }
finally { rmdirSync(lock); }
