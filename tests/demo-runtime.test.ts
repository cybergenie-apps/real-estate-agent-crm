import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { demoMode } from "../lib/config";
import * as demo from "../lib/demo-profile.mjs";

const fixture = {
  APP_URL: "http://127.0.0.1:47849",
  DATABASE_URL: "postgresql://sales_crm_local@127.0.0.1:55722/postgres",
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:55721",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "fixture-only-publishable-value",
  EMAIL_MODE: "demo",
  GOOGLE_SIGN_IN_ENABLED: "false",
  EMAIL_TRACKING_ENABLED: "false",
  EMAIL_TEST_RECIPIENTS: "fixture@example.test",
  RESEND_WEBHOOK_SECRET: "fixture-only-webhook-value",
  APP_LINK_SECRET: "fixture-link-value",
  CRON_SECRET: "fixture-cron-value",
  REAL_ESTATE_CRM_DEMO_STACK: "a".repeat(64),
  REAL_ESTATE_CRM_DEMO_WORKDIR: Buffer.from(process.cwd()).toString("base64url"),
};

test("demo mode requires local Auth as well as local Postgres", () => {
  const before = Object.fromEntries(Object.keys(fixture).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, fixture);
    assert.equal(demoMode(), true);
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://auth.example.invalid";
    assert.equal(demoMode(), false);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a demo rejects a different bind address or port", () => {
  assert.throws(() => demo.demoServerArgs(fixture.APP_URL, ["--hostname", "0.0.0.0"]), /loopback address/);
  assert.throws(() => demo.demoServerArgs(fixture.APP_URL, ["--port", "47850"]), /port in .env.local/);
});

test("demo startup rejects shell and phase-file overrides", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "crm-demo-launch-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, ".env.local"), Object.entries(fixture).map(([key, value]) => key + "=" + value).join("\n"));
  const launcher = fileURLToPath(new URL("../scripts/run-app.mjs", import.meta.url));
  const launch = (env: Record<string, string>) => spawnSync(process.execPath,
    [launcher, "dev", "--hostname", "127.0.0.1", "--port", "47849"], {
      cwd: folder,
      env: { PATH: dirname(process.execPath), NODE_ENV: "development", ...env },
      encoding: "utf8",
      timeout: 45_000,
    });

  const shell = launch({ EMAIL_MODE: "disabled" });
  assert.equal(shell.status, 1);
  assert.match(shell.stderr, /EMAIL_MODE does not match the demo profile/);

  writeFileSync(join(folder, ".env.development.local"), "NEXT_PUBLIC_SUPABASE_URL=https://auth.example.invalid\n");
  const phase = launch({});
  assert.equal(phase.status, 1);
  assert.match(phase.stderr, /NEXT_PUBLIC_SUPABASE_URL does not match the demo profile/);
});

test("a different database or a live provider key invalidates the demo profile", () => {
  assert.throws(() => demo.requireDemoEnvironment(fixture, {
    ...fixture, DATABASE_URL: "postgresql://fixture@db.example.invalid/postgres",
  }), /DATABASE_URL does not match the demo profile/);
  assert.throws(() => demo.requireDemoEnvironment(fixture, {
    ...fixture, RESEND_API_KEY: "fixture-key-from-different-environment",
  }), /Unset RESEND_API_KEY/);
});

test("demo checks bind a valid profile to the checkout that created it", {
  skip: process.platform === "win32" && "Uses a POSIX CLI fixture.",
}, (t) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "crm-demo-owner-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const copy = join(folder, "copy");
  const bin = join(folder, "bin");
  const ownerFolder = join(folder, "owner");
  const project = "estate-crm-runtime-test";
  const created = "2026-12-26T12:00:00Z";
  for (const path of [copy, ownerFolder]) {
    mkdirSync(join(path, "supabase", "migrations"), { recursive: true });
    writeFileSync(join(path, "supabase", "config.toml"),
      'project_id = "' + project + '"\n[api]\nport = 55721\n[db]\nport = 55722\n');
  }
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), [
    "#!/usr/bin/env node",
    'const [command, action] = process.argv.slice(2);',
    'if (command === "info") console.log("fixture-engine");',
    'else if (command === "inspect") console.log(process.env.DEMO_TEST_WORKDIR);',
    'else if (action === "inspect") console.log(process.env.DEMO_TEST_VOLUME_CREATED);',
    'else console.log("supabase_db_" + process.env.DEMO_TEST_PROJECT);',
  ].join("\n"), { mode: 0o700 });

  const receipt = createHash("sha256").update(JSON.stringify([
    ownerFolder, ownerFolder, "fixture-engine", project, "55721", "55722", created,
  ])).digest("hex");
  writeFileSync(join(copy, ".env.local"), Object.entries({
    ...fixture,
    REAL_ESTATE_CRM_DEMO_STACK: receipt,
    REAL_ESTATE_CRM_DEMO_WORKDIR: Buffer.from(ownerFolder).toString("base64url"),
  }).map(([key, value]) => key + "=" + value).join("\n"));
  const check = new URL("../lib/demo-stack.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    "import { demoProfileForTests } from " + JSON.stringify(check) + "; demoProfileForTests();"], {
    cwd: copy, encoding: "utf8", timeout: 45_000,
    env: {
      PATH: [bin, dirname(process.execPath)].join(delimiter),
      NODE_ENV: "test",
      DOCKER_HOST: "unix:///tmp/estate-crm-runtime-fixture.sock",
      DEMO_TEST_WORKDIR: ownerFolder,
      DEMO_TEST_PROJECT: project,
      DEMO_TEST_VOLUME_CREATED: created,
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot verify ownership/);
});
