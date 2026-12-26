import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { demoDatabaseRole, demoProfilePath, localUrl, readDemoFile } from "../lib/demo-profile.mjs";

const checkout = realpathSync(".");
const cliWorkdir = realpathSync(process.env.REAL_ESTATE_CRM_SUPABASE_WORKDIR || ".");
const config = readFileSync(join(cliWorkdir, "supabase", "config.toml"), "utf8");
const project = config.split(/^\[/m)[0].match(/^project_id\s*=\s*"([a-zA-Z0-9_-]+)"/m)?.[1];
if (!project) throw new Error("Expected a project ID in the local Supabase config.");

if (checkout !== cliWorkdir) {
  const source = join(checkout, "supabase", "migrations");
  const selected = join(cliWorkdir, "supabase", "migrations");
  const files = (path) => readdirSync(path).filter((name) => name.endsWith(".sql")).sort();
  const migrations = files(source);
  if (migrations.join() !== files(selected).join() || migrations.some((name) =>
    !readFileSync(join(source, name)).equals(readFileSync(join(selected, name))))) {
    throw new Error("The selected local Supabase workdir must contain this checkout's migrations.");
  }
}

function localPort(section) {
  const port = config.split("[" + section + "]")[1]?.split("\n[")[0]?.match(/^port\s*=\s*(\d+)\s*$/m)?.[1];
  if (!port) throw new Error("Expected a local port in the Supabase " + section + " config.");
  return port;
}

const apiPort = localPort("api");
const dbPort = localPort("db");
const appPort = process.env.REAL_ESTATE_CRM_PORT || "4374";
if (!/^\d{4,5}$/.test(appPort) || Number(appPort) < 1000 || Number(appPort) > 65535) {
  throw new Error("Set REAL_ESTATE_CRM_PORT to a valid local port.");
}

const previous = readDemoFile();
const previousApi = localUrl(previous.NEXT_PUBLIC_SUPABASE_URL, ["http:", "https:"]);
const previousDb = localUrl(previous.DATABASE_URL, ["postgres:", "postgresql:"]);
if (Object.keys(previous).length && (previous.EMAIL_MODE !== "demo" || !previousApi ||
    previousDb?.username !== demoDatabaseRole || !/^[a-f0-9]{64}$/.test(previousDb.password))) {
  throw new Error("Move the existing non-demo .env.local before creating a local demo.");
}

const localEnvironment = { ...process.env, SUPABASE_INTERNAL_IMAGE_REGISTRY: process.env.SUPABASE_INTERNAL_IMAGE_REGISTRY || "ghcr.io" };
delete localEnvironment.SUPABASE_ACCESS_TOKEN;
delete localEnvironment.SUPABASE_DB_PASSWORD;
const cliPath = resolve("node_modules", ".bin", process.platform === "win32" ? "supabase.cmd" : "supabase");
const redact = (value) => value.replace(/eyJ[\w.-]{30,}|sb_(?:secret|publishable)_[\w.-]+|postgres(?:ql)?:\/\/\S+/g, "[redacted]");
function command(file, args, quiet = false) {
  const run = spawnSync(file, args, { cwd: cliWorkdir, env: localEnvironment, encoding: "utf8", maxBuffer: 8_000_000,
    shell: file.endsWith(".cmd") });
  if (run.status !== 0 && !quiet) throw new Error(redact((run.stderr || run.stdout || run.error?.message || "Local command failed.").slice(-3700)));
  return run.status === 0 ? run.stdout : null;
}

const docker = (args) => command("docker", args).trim();
const dockerHost = (!localEnvironment.DOCKER_CONTEXT && localEnvironment.DOCKER_HOST) ||
  docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
if (!dockerHost.startsWith("unix:///") && !dockerHost.startsWith("npipe:////./pipe/")) {
  throw new Error("Demo setup requires a local Docker socket or named pipe.");
}
// Inspect and start the same daemon, including when Docker Desktop uses a named context.
localEnvironment.DOCKER_HOST = dockerHost;
delete localEnvironment.DOCKER_CONTEXT;

const daemon = docker(["info", "--format", "{{.ID}}"]);
const dbName = "supabase_db_" + project;
const digest = (values) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const ownershipError = "Cannot verify ownership of this local Supabase stack. Use the checkout that created it or choose an unused local project and ports.";
function volumeReceipt() {
  const volumes = docker(["volume", "ls", "--filter", "name=" + dbName, "--format", "{{.Name}}"]).split(/\r?\n/);
  if (!volumes.includes(dbName)) return null;
  const created = docker(["volume", "inspect", "--format", "{{.CreatedAt}}", dbName]);
  if (!created) throw new Error(ownershipError);
  return digest([checkout, cliWorkdir, daemon, project, apiPort, dbPort, created]);
}
function stackWorkdir() {
  const containers = docker(["container", "ls", "--all", "--filter", "name=" + dbName, "--format", "{{.Names}}"]).split(/\r?\n/);
  return containers.includes(dbName)
    ? docker(["inspect", "--format", '{{index .Config.Labels "com.supabase.cli.workdir"}}', dbName]) : null;
}

const cli = (args, quiet = false) => command(cliPath, args, quiet);
function getState() {
  let state;
  try {
    state = JSON.parse(cli(["status", "-o", "json"]));
  } catch {
    throw new Error("Could not read the local Supabase status.");
  }
  const api = localUrl(state.API_URL ?? state.SUPABASE_URL, ["http:", "https:"]);
  const db = localUrl(state.DB_URL, ["postgres:", "postgresql:"]);
  const admin = state.SECRET_KEY ?? state.SERVICE_ROLE_KEY;
  const publishable = state.PUBLISHABLE_KEY ?? state.ANON_KEY;
  if (!admin || !publishable || api?.port !== apiPort || db?.port !== dbPort || stackWorkdir() !== cliWorkdir) {
    throw new Error("Supabase must report this workdir and the configured loopback Auth and database ports.");
  }
  return { api, db, admin, publishable };
}

async function verifyLogin({ api, db }) {
  if (previousApi?.origin !== api.origin || previousDb?.host !== db.host || previousDb.pathname !== db.pathname) {
    throw new Error(ownershipError);
  }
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
  const legacy = !previous.REAL_ESTATE_CRM_DEMO_STACK && !!previousDb && runningWorkdir === cliWorkdir && !reset;
  if ((runningWorkdir !== null && runningWorkdir !== cliWorkdir) ||
      ((receipt || runningWorkdir !== null) && !owned && !legacy)) throw new Error(ownershipError);
  if (reset && !owned) throw new Error("Run demo:setup to verify the local demo before resetting it.");

  console.log("Starting the isolated local Supabase project…");
  if (!cli(["status", "-o", "json"], true)) {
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

const lock = join(tmpdir(), "real-estate-crm-" + digest([daemon, project]).slice(0, 24));
try {
  mkdirSync(lock, { mode: 0o700 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  throw new Error("Demo setup already holds the local lock " + lock + ". Remove it only after confirming setup has stopped.");
}
try { await setup(); }
finally { rmdirSync(lock); }
