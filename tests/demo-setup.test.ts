import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const setup = fileURLToPath(new URL("../scripts/local.mjs", import.meta.url));

test("demo setup refuses an existing stack without this checkout's profile", {
  skip: process.platform === "win32" && "Uses POSIX CLI fixtures.",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "crm-demo-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const commands = join(root, "node_modules", ".bin");
  const calls = join(root, "supabase-calls");
  mkdirSync(commands, { recursive: true });
  mkdirSync(join(root, "supabase"));
  writeFileSync(join(root, "supabase", "config.toml"),
    'project_id = "estate-crm-test"\n[api]\nport = 55721\n[db]\nport = 55722\n');
  writeFileSync(calls, "");

  writeFileSync(join(commands, "supabase"), [
    "#!/usr/bin/env node",
    'const { appendFileSync } = require("node:fs");',
    'const args = process.argv.slice(2);',
    'appendFileSync(process.env.DEMO_TEST_CALLS, args.join(" ") + "\\n");',
    'if (args[0] === "status") console.log("{}");',
    "else process.exit(2);",
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(commands, "docker"), [
    "#!/usr/bin/env node",
    'const target = "supabase_db_estate-crm-test";',
    'const [command, action] = process.argv.slice(2);',
    'if (command === "info") console.log("fixture-engine");',
    'else if (command === "inspect") console.log(process.cwd());',
    'else if (action === "ls") console.log(target);',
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
    timeout: 15_000,
  };

  for (const args of [[], ["--reset"]]) {
    const result = spawnSync(process.execPath, [setup, ...args], options);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.doesNotMatch(readFileSync(calls, "utf8"), /^(?:migration up|db reset|start)\b/m);
    assert.match(result.stderr, /verify ownership/i);
  }
});
