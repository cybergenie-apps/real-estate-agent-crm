import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { Webhook } from "svix";
import { createClient } from "@supabase/supabase-js";
import type { Member } from "../lib/auth";
import { campaignAction } from "../lib/campaigns";
import { demoMode } from "../lib/config";
import { makeToken } from "../lib/content";
import { crmAction } from "../lib/crm";
import { database, lockWorkspace, transaction } from "../lib/db";
import type { Action, Graph } from "../lib/domain";
import { submitInquiry, updatePreference } from "../lib/intake";
import { runWorker } from "../lib/journey-worker";
import { claimMessage, enqueue, finishMessage } from "../lib/outbox";
import { handleResendEvent, verifiedEvent } from "../lib/resend-events";
import { calendarDays } from "../lib/schedule";

loadEnvFile(".env.local");
assert.equal(demoMode(), true, "Database tests require an isolated local demo.");
const sql = database();
const prefix = randomUUID().slice(0, 7);
const zone = "America/Los_Angeles";
const date = new Date();
const [owner] = await sql<Member[]>`select id,name,role from crm.members where role = 'owner'`;
const [staff] = await sql<Member[]>`select id,name,role from crm.members where role = 'staff'`;
assert.ok(owner && staff, "Start a fresh seeded database.");
const action = (input: Action, as = owner, now = date) => transaction(async (db) => {
  await lockWorkspace(db);
  return await crmAction(db, as, input) ?? await campaignAction(db, as, input, now);
});
const record = async (input: Action) => (await action(input) as { id: string }).id;
const emailFor = (name: string) => name + "-" + prefix + "@crm.test";
const dateISO = (time: Date) => time.toISOString().slice(0, 10);
async function person(name: string, tags: string[], opted = true) {
  const id = await record({ action: "contact.save", contact: { name: "Test " + name, email: emailFor(name), phone: "", companyId: null, status: "lead", tags } });
  if (opted) await action({ action: "contact.consent", id, optedIn: true, source: "Synthetic integration fixture", effectiveOn: dateISO(date) });
  return id;
}

try {
  {
    const [permissions] = await sql`select current_user as actor,
      has_schema_privilege('anon','crm','USAGE') as anon,
      has_schema_privilege('authenticated','crm','USAGE') as authenticated,
      has_schema_privilege('service_role','crm','USAGE') as service,
      has_schema_privilege(current_user,'auth','CREATE') as can_create_in_auth`;
    assert.equal(permissions.actor, "sales_crm_local");
    for (const field of ["anon","authenticated","service","can_create_in_auth"]) assert.equal(permissions[field], false);
    const rest = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
    assert.ok((await rest.schema("crm").from("contacts").select("id").limit(1)).error);
    console.log("Verified the custom database role and unexposed CRM schema.");
  }
  const captured = emailFor("inquiry");
  const inquiry = { submissionId: randomUUID(), name: "Test Intake", email: captured, phone: "", message: "Tell me about the studio.", optIn: false };
  await Promise.all([submitInquiry(inquiry, null), submitInquiry(inquiry, null)]);
  const [capture] = await sql`select c.id,c.opted_in,
      (select count(*)::int from crm.inquiries where contact_id=c.id) as inquiries,
      (select count(*)::int from crm.tasks where contact_id=c.id) as tasks
    from crm.contacts c where c.email = ${captured}`;
  assert.deepEqual([capture.opted_in, capture.inquiries, capture.tasks], [false, 1, 1]);
  const token = makeToken({ purpose: "confirm", contactId: capture.id, email: captured, issuedAt: date.getTime(), expiresAt: Date.now() + 60000 });
  await updatePreference(token, "confirm");
  await updatePreference(token, "confirm");
  const [notice] = await sql`select count(*)::int as total from crm.events where contact_id = ${capture.id} and kind='consent.confirmed'`;
  assert.equal(notice.total, 1);
  console.log("Verified duplicate-safe inquiry capture, task creation, and one-time opt-in confirmation.");

  const templateId = await record({ action: "template.save", name: "Event fixture " + prefix, subject: "Pinned {{first_name}}", html: "<p>Original body</p>" });
  const timedId = await record({ action: "template.save", name: "Timeout fixture " + prefix, subject: "Timed out {{first_name}}", html: "<p>Timeout body</p>" });
  const eventsPerson = await person("event", ["qualify"]);
  const timeoutPerson = await person("timeout", ["qualify"]);
  const noPerson = await person("unqualified", []);
  const graph: Graph = { trigger: { kind: "manual" }, nodes: [
    { id: "start", kind: "start", next: "check" },
    { id: "check", kind: "if", condition: { kind: "tag", value: "qualify" }, yes: "wait", no: "end" },
    { id: "wait", kind: "wait", event: "tag.added", days: 1, yes: "event-email", no: "timeout-email" },
    { id: "event-email", kind: "email", templateId, next: "end" },
    { id: "timeout-email", kind: "email", templateId: timedId, next: "end" },
    { id: "end", kind: "end" },
  ] };
  const journey = await record({ action: "journey.save", name: "Test branches " + prefix, graph });
  await assert.rejects(action({ action: "journey.publish", id: journey }, staff), /manager/);
  const enrolledAt = new Date(Date.now() + 1000);
  await action({ action: "journey.publish", id: journey }, owner, enrolledAt);
  const enrollment = { action: "journey.enroll" as const, id: journey, contactIds: [eventsPerson, timeoutPerson, noPerson] };
  const attempts = await Promise.all([action(enrollment, owner, enrolledAt), action(enrollment, owner, enrolledAt)]) as { enrolled: number }[];
  assert.equal(attempts.reduce((sum, item) => sum + item.enrolled, 0), 3);
  await runWorker({ now: enrolledAt });
  const [notQualified] = await sql`select status from crm.enrollments where journey_id = ${journey} and contact_id = ${noPerson}`;
  assert.equal(notQualified.status, "finished");
  await action({ action: "template.save", id: templateId, name: "New template version " + prefix, subject: "Edited template", html: "<p>Edited body</p>" });
  await action({ action: "journey.pause", id: journey, paused: true });
  const eventTime = new Date(enrolledAt.getTime() + 1000);
  await sql`insert into crm.events (contact_id,kind,detail,happened_at) values (${eventsPerson},'tag.added','{}'::jsonb,${eventTime})`;
  const afterEvent = new Date(enrolledAt.getTime() + 2000);
  await runWorker({ now: afterEvent });
  assert.equal((await sql`select id from crm.outbox where contact_id = ${eventsPerson}`).length, 0);
  await action({ action: "journey.pause", id: journey, paused: false }, owner, afterEvent);
  await runWorker({ now: afterEvent });
  const [pinned] = await sql`select id,state, payload->>'subject' as subject from crm.outbox where contact_id = ${eventsPerson}`;
  assert.equal(pinned.subject, "Pinned Test");
  assert.equal(pinned.state, "simulated");
  await runWorker({ now: calendarDays(afterEvent, 1, zone) });
  const [timed] = await sql`select state,payload->>'subject' as subject from crm.outbox where contact_id = ${timeoutPerson}`;
  assert.equal(timed.subject, "Timed out Test");
  assert.equal(timed.state, "simulated");
  console.log("Verified role checks, concurrent enrollment, branching, pause/resume, version pinning, and wait timeout.");


  const tags = ["segment-" + prefix, "entered-" + prefix];
  const autoContact = await person("automatic", []);
  const autoSegment = await record({ action: "segment.save", name: "Automatic segment " + prefix, filter: { tags: [tags[0]], status: "lead" } });
  const [qualified] = await sql`select id from crm.stages where name = 'Qualified'`;
  const triggers: Graph["trigger"][] = [
    { kind: "segment", value: autoSegment },
    { kind: "tag.added", value: tags[1] },
    { kind: "deal.stage", value: qualified.id },
    { kind: "consent.confirmed" },
  ];
  const automatic: string[] = [];
  for (const trigger of triggers) {
    const id = await record({ action: "journey.save", name: trigger.kind + " " + prefix, graph: {
      trigger, nodes: [{ id: "start", kind: "start", next: "end" }, { id: "end", kind: "end" }],
    } });
    await action({ action: "journey.publish", id }, owner, new Date());
    automatic.push(id);
  }
  await action({ action: "contact.save", contact: {
    id: autoContact, name: "Test Automatic", email: emailFor("automatic"), phone: "", companyId: null, status: "lead", tags,
  } });
  await action({ action: "deal.save", title: "Auto stage test", contactId: autoContact, stageId: qualified.id, amountCents: 100,
    ownerId: null, closeOn: null, notes: "" });
  const [confirmed] = await sql`insert into crm.contacts (name,email) values ('Test Confirmation',${emailFor("automatic-confirmed")}) returning id`;
  const autoToken = makeToken({ purpose: "confirm", contactId: confirmed.id, email: emailFor("automatic-confirmed"),
    issuedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  await updatePreference(autoToken, "confirm");
  const triggerTime = new Date(Date.now() + 1500);
  await runWorker({ now: triggerTime });
  await runWorker({ now: triggerTime });
  const autoRuns = await sql`select journey_id,contact_id,status from crm.enrollments where journey_id in ${sql(automatic)}`;
  assert.equal(autoRuns.length, 4);
  assert.ok(autoRuns.every((item) => item.status === "finished"));
  assert.ok(autoRuns.some((item) => item.journey_id === automatic[3] && item.contact_id === confirmed.id));
  console.log("Verified saved-segment, tag, deal-stage, and confirmed-opt-in entry without replay enrollment.");

  const branchTag = "audience-" + prefix;
  const eligible = await person("eligible", [branchTag]);
  const excluded = await person("excluded", [branchTag], false);
  const segment = await record({ action: "segment.save", name: "Test segment " + prefix, filter: { tags: [branchTag], status: null } });
  const broadcast = await record({ action: "broadcast.save", name: "Test broadcast " + prefix, segmentId: segment, templateId });
  // Exercise audience approval inside a full future sending window regardless of test time.
  const schedule = new Date(date);
  schedule.setUTCDate(schedule.getUTCDate()+3);
  schedule.setUTCHours(18,0,0,0);
  const request = { id: broadcast, scheduledAt: schedule.toISOString() };
  const before = await action({ action: "broadcast.preview", ...request }) as { total: number; previewToken: string };
  assert.equal(before.total, 1);
  await action({ action: "contact.consent", id: excluded, optedIn: true, source: "Synthetic fixture", effectiveOn: dateISO(date) });
  await assert.rejects(action({ action: "broadcast.approve", ...request, previewToken: before.previewToken }), /changed/);
  const fresh = await action({ action: "broadcast.preview", ...request }) as typeof before;
  await assert.rejects(action({ action: "broadcast.approve", ...request, previewToken: fresh.previewToken }, staff), /manager/);
  await action({ action: "broadcast.approve", ...request, previewToken: fresh.previewToken });
  await person("joined-later", [branchTag]);
  const optOut = makeToken({ purpose: "unsubscribe", contactId: eligible, email: emailFor("eligible"), issuedAt: date.getTime() });
  await updatePreference(optOut, "unsubscribe");
  const [canceled] = await sql`select state from crm.outbox where broadcast_id = ${broadcast} and contact_id = ${eligible}`;
  assert.equal(canceled.state, "cancelled");
  assert.equal((await sql`select id from crm.outbox where broadcast_id = ${broadcast}`).length, 2);
  await action({ action: "broadcast.cancel", id: broadcast });
  console.log("Verified audience preview, stale approvals, frozen membership, and opt-out after queueing.");

  const target = await person("delivery", []);
  const sendTime = new Date(Date.now() + 3000);
  const created = await transaction((db) => enqueue(db, { kind: "test", now: sendTime, mail: {
    from: "test@sales-crm.example", to: [emailFor("delivery")], subject: "Receipt fixture " + prefix, text: "Synthetic content",
  } }));
  const claimed = await Promise.all([claimMessage(sendTime), claimMessage(sendTime)]);
  const handled = claimed.find((item) => item?.id === created);
  assert.ok(handled);
  assert.equal(claimed.filter((item) => item?.id === created).length, 1);
  const providerId = randomUUID();
  await finishMessage(handled, { state: "accepted", providerId }, sendTime);
  const envelope = { type: "email.delivered", created_at: sendTime.toISOString(), data: { email_id: providerId, message_id: "<fixture@example.com>" } };
  const raw = JSON.stringify(envelope);
  const stamp = new Date();
  const key = "msg_" + prefix;
  const signer = new Webhook(process.env.RESEND_WEBHOOK_SECRET!);
  const headers = new Headers({ "svix-id": key, "svix-timestamp": String(Math.floor(stamp.getTime()/1000)), "svix-signature": signer.sign(key, stamp, raw) });
  assert.throws(() => verifiedEvent(raw + " ", headers), /signature/);
  const verified = verifiedEvent(raw, headers);
  assert.ok(verified);
  await Promise.all([handleResendEvent(key, verified.event), handleResendEvent(key, verified.event)]);
  await handleResendEvent("later-" + prefix, { ...envelope, type: "email.sent" });
  const [delivered] = await sql`select state,message_id,opened_at from crm.outbox where id = ${created ?? null}`;
  assert.equal(delivered.state, "delivered");
  assert.equal(delivered.message_id, "<fixture@example.com>");
  assert.equal(delivered.opened_at, null);
  await handleResendEvent("bounce-" + prefix, { ...envelope, type: "email.bounced", data: { ...envelope.data, bounce: { type: "Permanent" } } });
  const [suppression] = await sql`select reason from crm.suppression where email = ${emailFor("delivery")}`;
  assert.equal(suppression.reason, "Hard bounce");
  assert.ok(target);
  console.log("Verified concurrent claim leases, signed webhook replay, event ordering, and hard-bounce suppression.");

  const uncertain = await transaction((db) => enqueue(db, { kind: "test", now: sendTime, mail: {
    from: "test@sales-crm.example", to: [emailFor("uncertain")], subject: "Uncertain fixture " + prefix, text: "Synthetic content",
  } }));
  const retry = await claimMessage(sendTime);
  assert.equal(retry?.id, uncertain);
  await finishMessage(retry!, { state: "retry", note: "Ambiguous provider response" }, sendTime);
  await runWorker({ now: new Date(sendTime.getTime() + 23 * 3_600_000) });
  const [review] = await sql`select state,attempts from crm.outbox where id = ${uncertain ?? null}`;
  assert.deepEqual([review.state, review.attempts], ["review", 1]);
  console.log("Verified uncertain delivery goes to review without a send beyond the idempotency window.");

} finally {
  await sql.end();
}
