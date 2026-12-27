import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localUrl, readDemoFile, requireDemoEnvironment } from "./demo-profile.mjs";

export const ownershipError = "Cannot verify ownership of this local Supabase stack. Use the checkout that created it or choose an unused local project and ports.";
const digest = (values) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

export function demoStack(workdir = ".") {
  const checkout = realpathSync(".");
  const cliWorkdir = realpathSync(workdir);
  const supabaseDir = join(cliWorkdir, "supabase");
  if (["config.json", "config.jsonc"].some((name) => existsSync(join(supabaseDir, name)))) {
    throw new Error("Demo setup requires a single Supabase config.toml.");
  }
  const config = readFileSync(join(supabaseDir, "config.toml"), "utf8");
  const project = config.split(/^\[/m)[0].match(/^[ \t]*project_id\s*=\s*"([a-z0-9][a-z0-9_-]{0,39})"[ \t]*(?:#.*)?$/m)?.[1];
  if (!project) throw new Error("Use a canonical local Supabase project ID of up to 40 lowercase characters.");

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
    if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Expected a local port in the Supabase " + section + " config.");
    return port;
  }

  const apiPort = localPort("api");
  const dbPort = localPort("db");
  const network = "supabase_network_" + project;
  const localEnvironment = {
    ...process.env,
    SUPABASE_INTERNAL_IMAGE_REGISTRY: process.env.SUPABASE_INTERNAL_IMAGE_REGISTRY || "ghcr.io",
    SUPABASE_PROJECT_ID: project,
    SUPABASE_API_PORT: apiPort,
    SUPABASE_DB_PORT: dbPort,
    SUPABASE_NETWORK_ID: network,
    SUPABASE_SERVICES_HOSTNAME: "127.0.0.1",
    SUPABASE_EXPERIMENTAL_STACK: "0",
  };
  delete localEnvironment.SUPABASE_CLI_BINARY_OVERRIDE;
  delete localEnvironment.SUPABASE_WORKDIR;
  delete localEnvironment.SUPABASE_STACK;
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
  function namedResourceExists(kind, name) {
    return docker([kind, "ls", "--filter", "name=" + name, "--format", "{{.Name}}"]).split(/\r?\n/).includes(name);
  }

  function volumeReceipt() {
    if (!namedResourceExists("volume", dbName)) return null;
    const created = docker(["volume", "inspect", "--format", "{{.CreatedAt}}", dbName]);
    if (!created) throw new Error(ownershipError);
    return digest([checkout, cliWorkdir, daemon, project, apiPort, dbPort, created]);
  }
  function stackWorkdir() {
    const containers = docker(["container", "ls", "--all", "--filter", "name=" + dbName, "--format", "{{.Names}}"]).split(/\r?\n/);
    return containers.includes(dbName)
      ? docker(["inspect", "--format", '{{index .Config.Labels "com.supabase.cli.workdir"}}', dbName]) : null;
  }

  function hasRemainingResources() {
    return namedResourceExists("volume", "supabase_storage_" + project) || namedResourceExists("network", network) ||
      !!docker(["container", "ls", "--all", "--filter", "label=com.supabase.cli.project=" + project, "--format", "{{.Names}}"]);
  }

  const cli = (args, quiet = false) => command(cliPath, [...args, "--workdir", cliWorkdir], quiet);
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

  const lock = join(tmpdir(), "real-estate-crm-" + digest([daemon, project]).slice(0, 24));
  return { checkout, cliWorkdir, localEnvironment, cli, getState, volumeReceipt, stackWorkdir, hasRemainingResources, lock };
}

export function demoTargetMatches(fixture, { api, db }) {
  const configuredAuth = localUrl(fixture.NEXT_PUBLIC_SUPABASE_URL, ["http:", "https:"]);
  const configuredDb = localUrl(fixture.DATABASE_URL, ["postgres:", "postgresql:"]);
  return configuredAuth?.origin === api.origin && configuredDb?.host === db.host && configuredDb.pathname === db.pathname;
}

/** @param {Record<string, string>} fixture */
export function verifyDemoStack(fixture) {
  const stack = demoStack(Buffer.from(fixture.REAL_ESTATE_CRM_DEMO_WORKDIR, "base64url").toString("utf8"));
  if (stack.volumeReceipt() !== fixture.REAL_ESTATE_CRM_DEMO_STACK || stack.stackWorkdir() !== stack.cliWorkdir) {
    throw new Error(ownershipError);
  }
  const target = stack.getState();
  if (!demoTargetMatches(fixture, target) || target.publishable !== fixture.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("The demo profile does not match the running local Supabase stack. Run npm run demo:setup.");
  }
}

export function demoProfileForTests() {
  const fixture = readDemoFile();
  const verified = requireDemoEnvironment(fixture, { ...fixture, ...process.env });
  verifyDemoStack(verified);
  return verified;
}
