import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const setup = fileURLToPath(new URL("../scripts/local.mjs", import.meta.url));

test("demo setup checks ownership and pins the selected CLI target", {
  skip: process.platform === "win32" && "Uses POSIX CLI fixtures.",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "crm-demo-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const commands = join(root, "node_modules", ".bin");
  const launcher = join(root, "node_modules", "supabase", "dist", "supabase.js");
  const calls = join(root, "supabase-calls");
  mkdirSync(commands, { recursive: true });
  mkdirSync(dirname(launcher), { recursive: true });
  mkdirSync(join(root, "supabase", "migrations"), { recursive: true });
  writeFileSync(join(root, "supabase", "config.toml"),
    'project_id = "estate-crm-test"\n[api]\nport = 55721\n[db]\nport = 55722\n');
  writeFileSync(calls, "");

  writeFileSync(launcher, [
    'const { appendFileSync } = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const keys = ["SUPABASE_PROJECT_ID", "SUPABASE_API_PORT", "SUPABASE_DB_PORT",',
    '  "SUPABASE_NETWORK_ID", "SUPABASE_SERVICES_HOSTNAME", "SUPABASE_CLI_BINARY_OVERRIDE"];',
    'const selectors = Object.fromEntries(keys.map((key) => [key, process.env[key]]));',
    'appendFileSync(process.env.DEMO_TEST_CALLS, JSON.stringify({ args, ...selectors }) + "\\n");',
    'if (args[0] === "status" && process.env.DEMO_TEST_EMPTY !== "1") console.log("{}");',
    "else process.exit(2);",
  ].join("\n"));
  writeFileSync(join(commands, "docker"), [
    "#!/usr/bin/env node",
    'const target = "supabase_db_estate-crm-test";',
    'const [command, action] = process.argv.slice(2);',
    'if (command === "info") console.log("fixture-engine");',
    'else if (command === "inspect") console.log(process.cwd());',
    'else if (action === "ls") {',
    '  if (process.env.DEMO_TEST_EMPTY !== "1") console.log(target);',
    '  if (process.env.DEMO_TEST_LEFTOVER === "1" && command === "volume" && process.argv.includes("name=supabase_storage_estate-crm-test")) {',
    '    console.log("supabase_storage_estate-crm-test");',
    '  }',
    '}',
    'else if (action === "inspect") console.log("2026-12-26T12:00:00Z");',
    "else process.exit(2);",
  ].join("\n"), { mode: 0o700 });

  const options = {
    cwd: root,
    env: {
      ...process.env,
      PATH: [commands, dirname(process.execPath), process.env.PATH].join(delimiter),
      DOCKER_CONTEXT: "",
      DOCKER_HOST: "unix:///tmp/estate-crm-fixture.sock",
      DEMO_TEST_CALLS: calls,
      REAL_ESTATE_CRM_PORT: "",
      REAL_ESTATE_CRM_SUPABASE_WORKDIR: "",
    },
    encoding: "utf8" as const,
    timeout: 45_000,
  };

  const invalidPort = spawnSync(process.execPath, [setup], {
    ...options,
    env: { ...options.env, REAL_ESTATE_CRM_PORT: "04374" },
  });
  assert.equal(invalidPort.status, 1);
  assert.match(invalidPort.stderr, /valid local port/);

  for (const args of [[], ["--reset"]]) {
    const result = spawnSync(process.execPath, [setup, ...args], options);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.doesNotMatch(readFileSync(calls, "utf8"), /"args":\["(?:migration|db|start)"/);
    assert.match(result.stderr, /verify ownership/i);
  }

  const isolated = join(root, "fresh demo");
  mkdirSync(join(isolated, "supabase", "migrations"), { recursive: true });
  writeFileSync(join(isolated, "supabase", "config.toml"), readFileSync(join(root, "supabase", "config.toml")));
  const fresh = spawnSync(process.execPath, [setup], {
    ...options,
    env: { ...options.env,
      DEMO_TEST_EMPTY: "1",
      REAL_ESTATE_CRM_SUPABASE_WORKDIR: isolated,
      SUPABASE_WORKDIR: join(root, "other-project"),
      SUPABASE_PROJECT_ID: "other-project",
      SUPABASE_DB_PORT: "56782",
      SUPABASE_NETWORK_ID: "other-network",
      SUPABASE_CLI_BINARY_OVERRIDE: join(root, "other-supabase-binary"),
      SUPABASE_API_PORT: "56781",
      SUPABASE_SERVICES_HOSTNAME: "other.example.invalid",
    },
  });
  assert.equal(fresh.error, undefined);
  assert.equal(fresh.status, 1);
  const commandsUsed = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const start = commandsUsed.find(({ args }) => args[0] === "start");
  assert.deepEqual(start?.args.slice(-2), ["--workdir", realpathSync(isolated)]);
  assert.equal(start?.SUPABASE_PROJECT_ID, "estate-crm-test");
  assert.equal(start?.SUPABASE_DB_PORT, "55722");
  assert.equal(start?.SUPABASE_NETWORK_ID, "supabase_network_estate-crm-test");
  assert.equal(start?.SUPABASE_CLI_BINARY_OVERRIDE, undefined);
  assert.equal(start?.SUPABASE_API_PORT, "55721");
  assert.equal(start?.SUPABASE_SERVICES_HOSTNAME, "127.0.0.1");

  writeFileSync(calls, "");
  const partialStack = spawnSync(process.execPath, [setup], {
    ...options,
    env: { ...options.env, DEMO_TEST_EMPTY: "1", DEMO_TEST_LEFTOVER: "1" },
  });
  assert.equal(partialStack.status, 1);
  assert.match(partialStack.stderr, /verify ownership/i);
  assert.equal(readFileSync(calls, "utf8"), "");

  const shared = join(root, "shared-demo");
  mkdirSync(join(shared, "supabase", "migrations"), { recursive: true });
  writeFileSync(join(shared, "supabase", "config.toml"), readFileSync(join(root, "supabase", "config.toml")));
  writeFileSync(join(root, ".env.local"), [
    "EMAIL_MODE=demo",
    "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55721",
    "DATABASE_URL=postgresql://sales_crm_local:" + "a".repeat(64) + "@127.0.0.1:55722/postgres",
  ].join("\n"));
  writeFileSync(calls, "");
  const legacyCopy = spawnSync(process.execPath, [setup], {
    ...options,
    env: { ...options.env, REAL_ESTATE_CRM_SUPABASE_WORKDIR: shared },
  });
  assert.equal(legacyCopy.error, undefined);
  assert.equal(legacyCopy.status, 1);
  assert.match(legacyCopy.stderr, /verify ownership/i);
  assert.equal(readFileSync(calls, "utf8"), "");
});
