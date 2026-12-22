import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "csv-parse/sync";
import { calendarDays, localDay, nextWindow, type Settings } from "../lib/schedule";
import { graphProblem, firstGraph, matchesSegment, type Graph } from "../lib/domain";
import { cleanHtml, makeToken, mergeTemplate, readToken } from "../lib/content";
import { classifyReply } from "../lib/resend-events";
import { readContacts, serializeCsv } from "../lib/csv";
import { authCookieOptions, emailMode, privacyNoticeUrl } from "../lib/config";
import { signOutSession } from "../lib/auth";
import { AuthError } from "@supabase/supabase-js";
import { deliver, type Message } from "../lib/outbox";

const config: Settings = { name: "Test", mailing_address: "Synthetic address", timezone: "America/Los_Angeles",
  window_start: 540, window_end: 1020, sending_days: [1,2,3,4,5] };

test("local calendar delays retain the wall clock across spring and fall DST", () => {
  assert.equal(calendarDays(new Date("2026-03-07T18:00:00Z"), 1, config.timezone).toISOString(), "2026-03-08T17:00:00.000Z");
  assert.equal(calendarDays(new Date("2026-10-31T17:00:00Z"), 1, config.timezone).toISOString(), "2026-11-01T18:00:00.000Z");
  assert.equal(localDay(new Date("2026-11-25T02:05:00Z"), config.timezone), "2026-11-24");
});
test("sending windows skip weekends and keep time inside the current window", () => {
  assert.equal(nextWindow(new Date("2026-11-27T23:00:00Z"), config).toISOString(), "2026-11-27T23:00:00.000Z");
  assert.equal(nextWindow(new Date("2026-11-28T01:00:00Z"), config).toISOString(), "2026-11-30T17:00:00.000Z");
  assert.equal(nextWindow(new Date("2026-11-27T23:00:00Z"), config, true).toISOString(), "2026-11-30T17:00:00.000Z");
});
test("journey graphs reject cycles, missing destinations, and inaccessible steps", () => {
  const bad = (graph: Graph["nodes"]) => graphProblem({ ...firstGraph, nodes: graph });
  assert.equal(graphProblem(firstGraph), undefined);
  assert.match(graphProblem({...firstGraph,trigger:{kind:"property.received"}}) ?? "", /listing or open house/);
  assert.match(bad([{ id: "start", kind: "start", next: "absent" }, { kind: "end", id: "end" }]) ?? "", /existing step/);
  assert.match(bad([{ id: "start", kind: "start", next: "delay" },
    { id: "delay", kind: "delay", days: 1, next: "start" }, { kind: "end", id: "end" }]) ?? "", /loop/);
  assert.match(bad([...firstGraph.nodes, { id: "extra", kind: "end" }]) ?? "", /Connect every step/);
});
test("saved segments match all tags and exclude archived contacts", () => {
  assert.equal(matchesSegment({ status: "active", tags: ["a","b"] }, { status: null, tags: ["b"] }), true);
  assert.equal(matchesSegment({ status: "archived", tags: ["a"] }, { status: null, tags: ["a"] }), false);
  assert.equal(matchesSegment({ status: "lead", tags: ["b"] }, { status: "lead", tags: ["a","b"] }), false);
});
test("CSV preview detects existing and in-file duplicate emails without importing consent", () => {
  const csv = 'Full name,Email,Tags,Opted in\r\n"Ada, Lee",ada@example.com,renewal;new,true\r\nAda,ADA@EXAMPLE.COM,,true\r\nBob,bob@example.com,,true\r\nBad,not-an-email,,true';
  const result = readContacts(csv, [{ email: "bob@example.com" }], { name: 0, email: 1, tags: 2 });
  assert.deepEqual(result.rows.map((row) => row.status), ["ready","duplicate","duplicate","invalid"]);
  const first = result.rows[0];
  assert.ok(first.status !== "invalid");
  assert.deepEqual(first.contact.tags, ["renewal","new"]);
  assert.equal("opted_in" in first.contact, false);
});
test("rich text sanitization and merge fields escape contact and business data", () => {
  const html = cleanHtml('<p onclick="bad()">Hello {{name}}</p><script>alert(1)</script><a href="javascript:test">bad</a>');
  const result = mergeTemplate({ subject: "Welcome, {{first_name}}", html }, { name: "<tag> Customer", email: "test@example.com" }, "Business");
  assert.equal(result.subject, "Welcome, <tag>");
  assert.match(result.html, /&lt;tag&gt;/);
  assert.doesNotMatch(result.html, /onclick|<script|javascript:/);
});
test("signed tokens reject tampering, expiry, and purpose substitution", () => {
  process.env.APP_LINK_SECRET = "unit-test-only-secret".repeat(3);
  const token = makeToken({ purpose: "confirm", email: "x@example.com", issuedAt: 100, expiresAt: 200 });
  assert.equal(readToken(token,"confirm",150).email,"x@example.com");
  assert.throws(() => readToken(token + "x","confirm",150));
  assert.throws(() => readToken(token,"confirm",200));
  assert.throws(() => readToken(token,"confirm",210));
  assert.throws(() => readToken(token,"unsubscribe",150));
});
test("privacy notice accepts only configured HTTPS destinations without credentials", () => {
  const previous = process.env.PRIVACY_NOTICE_URL;
  try {
    for (const invalid of ["not a URL","http://example.com/privacy","https://user:password@example.com/privacy","javascript:alert(1)"]) {
      process.env.PRIVACY_NOTICE_URL = invalid;
      assert.equal(privacyNoticeUrl(),undefined);
    }
    delete process.env.PRIVACY_NOTICE_URL;
    assert.equal(privacyNoticeUrl(),undefined);
    process.env.PRIVACY_NOTICE_URL = "https://example.com/privacy";
    assert.equal(privacyNoticeUrl(),"https://example.com/privacy");
  } finally {
    if (previous === undefined) delete process.env.PRIVACY_NOTICE_URL;
    else process.env.PRIVACY_NOTICE_URL = previous;
  }
});
test("server cookie policy follows the HTTPS app origin", () => {
  const previous = process.env.APP_URL;
  try {
    process.env.APP_URL = "https://crm.example.com";
    assert.deepEqual(authCookieOptions(),{httpOnly:true,sameSite:"lax",secure:true});
    process.env.APP_URL = "http://127.0.0.1:4374";
    assert.deepEqual(authCookieOptions(),{httpOnly:true,sameSite:"lax",secure:false});
  } finally {
    if (previous === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previous;
  }
});
test("sign-out reports provider failure",async () => {
  await signOutSession({signOut:async()=>({error:null})});
  await assert.rejects(signOutSession({signOut:async()=>({error:new AuthError("Synthetic provider error")})}),/Could not sign out/);
});
test("reply classification keeps automated replies active and isolates mismatched threads", () => {
  const expected = "customer@example.com";
  const reply = { from: "Person <customer@example.com>", text: "I’m free Tuesday.", message_id: "<reply@example.com>",
    headers: { "In-Reply-To": "<original@example.com>" } };
  assert.equal(classifyReply(reply, expected, "<original@example.com>").state, "matched");
  assert.equal(classifyReply(reply, expected, "<another@example.com>").state, "review");
  assert.equal(classifyReply({ ...reply, from: "forwarded@example.com" }, expected, "<original@example.com>").state, "review");
  assert.equal(classifyReply({ ...reply, authentication: { dmarc: "fail" } }, expected, "<original@example.com>").state, "review");
  assert.equal(classifyReply({ ...reply, headers: { "Auto-Submitted": "auto-replied" } }, expected, "<original@example.com>").state, "automatic");
});

test("exports guard spreadsheet cells and preserve numeric data", () => {
  const csv = serializeCsv(["Name", "Value"], [[" =SUM(A1)", -3], ['Quoted "value"', true], ["+14155550123", "Normal"]]);
  assert.deepEqual(parse(csv), [
    ["Name", "Value"], ["' =SUM(A1)", "-3"], ['Quoted "value"', "true"], ["'+14155550123", "Normal"],
  ]);
});

test("live Resend dispatch fails closed and uses the documented quota and idempotency contract", async (context) => {
  const fixture = {
    APP_URL:"https://crm.example",EMAIL_MODE:"live",VERCEL:"1",VERCEL_ENV:"production",VERCEL_TARGET_ENV:"production",
    APP_LINK_SECRET:"a".repeat(32), CRON_SECRET:"b".repeat(32), EMAIL_FROM:"CRM <test@crm.example>",
    RESEND_API_KEY:"provider-fixture",RESEND_INBOUND_DOMAIN:"replies.crm.example",RESEND_WEBHOOK_SECRET:"signed-webhook-fixture",
  };
  const prior = Object.fromEntries(Object.keys(fixture).map((key) => [key,process.env[key]]));
  context.after(() => {
    for (const [key,value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env,fixture);
  const message:Message = {
    id:"example-message",kind:"direct",recipient:"recipient@example.com",contact_id:null,enrollment_id:null,
    payload:{from:fixture.EMAIL_FROM,to:["recipient@example.com"],subject:"Test",text:"Synthetic body"},
    alias:null,state:"sending",note:null,attempts:1,next_at:new Date(),first_attempt_at:new Date(),accepted_at:null,
    claim_id:null,provider_id:null,message_id:null,tracking_at_send:false,created_at:new Date(),inquiry_id:null,
  };
  const replies = [
    Response.json({id:"rs-example"},{headers:{"x-resend-daily-quota":"73"}}),
    Response.json({name:"daily_quota_exceeded"},{status:429}),
  ];
  const send = context.mock.method(globalThis,"fetch",async (url: unknown, options: RequestInit) => {
    assert.equal(url,"https://api.resend.com/emails");
    assert.equal(new Headers(options.headers).get("Idempotency-Key"),"real-estate-crm/" + message.id);
    assert.deepEqual(JSON.parse(String(options.body)).to,message.payload.to);
    return replies.shift();
  });
  assert.equal(emailMode(),"live");
  process.env.VERCEL_TARGET_ENV = "staging";
  assert.equal((await deliver(message)).state,"review");
  process.env.VERCEL_TARGET_ENV = "production";
  process.env.CRON_SECRET = "too-short";
  assert.equal(emailMode(),"disabled");
  process.env.CRON_SECRET = fixture.APP_LINK_SECRET;
  assert.equal(emailMode(),"disabled");
  assert.equal(send.mock.callCount(),0);
  process.env.CRON_SECRET = fixture.CRON_SECRET;
  const expired = new Date(message.created_at.getTime()+48*3_600_000);
  assert.equal((await deliver({...message,kind:"confirmation"},expired)).state,"expired");
  assert.equal((await deliver({...message,kind:"receipt",inquiry_id:"synthetic-inquiry"},expired)).state,"expired");
  assert.equal(send.mock.callCount(),0);
  assert.deepEqual(await deliver(message),{state:"accepted",providerId:"rs-example",quotaUsed:73});
  const exhausted = await deliver(message);
  assert.equal(exhausted.quotaUsed,100);
  assert.equal(exhausted.state,"retry");
  assert.match(exhausted.holdUntil?.toISOString() ?? "",/T00:00:00\.000Z$/);
});
