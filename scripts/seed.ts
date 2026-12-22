import { createClient } from "@supabase/supabase-js";
import type { Member } from "../lib/auth";
import { campaignAction } from "../lib/campaigns";
import { demoMode, isLocal } from "../lib/config";
import { crmAction } from "../lib/crm";
import { database, lockWorkspace, transaction, type Tx } from "../lib/db";
import type { Action, Graph } from "../lib/domain";
import { runWorker } from "../lib/journey-worker";
import { calendarDays, localDay } from "../lib/schedule";

if (!demoMode()) throw new Error("Seed data is only allowed in an isolated local demo.");
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const secret = process.env.SUPABASE_LOCAL_ADMIN_KEY;
if (!url || !isLocal(new URL(url).hostname) || !secret) throw new Error("Use npm run demo:setup to read local Auth credentials.");
const auth = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
const users = await auth.listUsers();
if (users.error) throw new Error("Could not load local Supabase Auth fixtures.");
async function localUser(email: string) {
  const existing = users.data.users.find((item) => item.email === email);
  if (existing) return existing.id;
  const result = await auth.createUser({ email, password: "Cedar-demo-only-2026", email_confirm: true });
  if (result.error || !result.data.user) throw new Error("Could not create a local demo user.");
  return result.data.user.id;
}
const owner: Member = { id: await localUser("owner@cedar.example"), name: "Avery Brooks", role: "owner" };
const staff: Member = { id: await localUser("staff@cedar.example"), name: "Noah Reed", role: "staff" };
const manager: Member = { id: await localUser("manager@cedar.example"), name: "Morgan Flores", role: "manager" };
await localUser("visitor@cedar.example");
const now = new Date();
const zone = "America/Los_Angeles";
const today = localDay(now, zone);
const day = (offset: number) => localDay(calendarDays(now, offset, zone), zone);

function getId(result: unknown) {
  const value = result as { id?: unknown };
  if (typeof value?.id !== "string") throw new Error("Could not seed a CRM record.");
  return value.id;
}
function create(sql: Tx, action: Action) {
  return crmAction(sql, owner, action).then(getId);
}

try {
  const seeded = await transaction(async (sql) => {
    await lockWorkspace(sql);
    const [found] = await sql`select id from crm.members where role = 'owner'`;
    if (found) {
      if (found.id !== owner.id) throw new Error("This local database already belongs to a different workspace owner.");
      await sql`insert into crm.members (id,name,role) values (${manager.id},${manager.name},${manager.role}) on conflict (id) do nothing`;
      return false;
    }
    for (const person of [owner, staff, manager]) await sql`insert into crm.members (id,name,role) values (${person.id},${person.name},${person.role})`;
    await crmAction(sql, owner, { action: "settings.save", settings: {
      name: "Cedar & Finch Realty", mailingAddress: "100 Example Avenue, Suite 2, Test City, CA 90000",
      timeZone: zone, start: 0, end: 1440, days: [1,2,3,4,5,6,7],
    }});
    const studio = await create(sql, { action: "company.save", name: "Harbor House", website: "https://harbor-house.example", notes: "Local staging and design partner." });
    const fieldnote = await create(sql, { action: "company.save", name: "Fieldnote Lending", website: "https://fieldnote.example", notes: "Independent mortgage office." });
    const juniper = await create(sql, { action: "company.save", name: "Juniper Inspections", website: "", notes: "Residential inspection team." });
    await crmAction(sql, owner, { action: "field.save", entity: "contact", key: "counseling_interest",
      label: "Consultation interest", kind: "select", choices: ["Buying", "Consultation", "Selling"], active: true });
    await crmAction(sql, owner, { action: "field.save", entity: "deal", key: "closing_plan",
      label: "Closing plan", kind: "text", choices: [], active: true });
    const contacts = [
      ["Jordan Lee", "jordan@fieldnote.example", fieldnote, "active", ["newsletter", "buyer", "website"]],
      ["Maya Patel", "maya@harbor-house.example", studio, "active", ["newsletter", "seller", "referral"]],
      ["Sam Rivera", "sam@juniper.example", juniper, "lead", ["newsletter"]],
      ["Ellis Morgan", "ellis@cedar.example", null, "lead", ["website"]],
      ["Toni Wilson", "toni@cedar.example", null, "customer", ["newsletter","past-client"]],
      ["Casey Park", "casey@cedar.example", null, "lead", ["referral"]],
    ] as const;
    const people: string[] = [];
    for (const [index, [name, email, companyId, status, tags]] of contacts.entries()) {
      const id = await create(sql, { action: "contact.save", contact: { name, email, companyId, status, tags: [...tags], phone: "",
        source: index % 2 ? "Referral" : "Website inquiry", ownerId: index % 2 ? staff.id : owner.id,
        custom: { counseling_interest: index > 3 ? "Selling" : index === 3 ? "Consultation" : "Buying" } } });
      people.push(id);
      if ([0, 1, 4].includes(index)) await crmAction(sql, owner, { action: "contact.consent", id, optedIn: true,
        source: "Synthetic demo newsletter sign-up", effectiveOn: day(-3) });
    }
    const listing = await create(sql,{action:"listing.save",title:"Maple Court bungalow",address:"42 Maple Court, Example City, CA",
      ownerId:owner.id,published:true});
    const secondListing = await create(sql,{action:"listing.save",title:"Juniper Lane townhome",address:"18 Juniper Lane, Example City, CA",
      ownerId:staff.id,published:true});
    const tomorrow = calendarDays(now,1,zone);
    await create(sql,{action:"openHouse.save",listingId:listing,startsAt:tomorrow.toISOString(),
      endsAt:new Date(tomorrow.getTime()+2*3600000).toISOString(),published:true});
    const stages = await sql<{ id: string }[]>`select id from crm.stages where pipeline='buyer' order by position`;
    const sellers = await sql<{ id: string }[]>`select id from crm.stages where pipeline='seller' order by position`;
    const deals = [
      ["Maple Court buyer search", 0, 2, 885_000, 12],
      ["Juniper Lane listing", 1, 1, 640_000, 17],
      ["First-home search", 2, 0, 450_000, 20],
      ["Maple Court showing", 3, 0, 275_000, 9],
      ["Parkside closing", 4, 3, 560_000, -8],
      ["Seller consultation", 5, 1, 315_000, 15],
    ] as const;
    for (const [title, person, stage, amountCents, closeIn] of deals) {
      await create(sql, { action: "deal.save", title, contactId: people[person], stageId: (person === 1 || person === 5 ? sellers : stages)[person === 4 ? 5 : stage].id, amountCents,
        listingId: person === 1 ? secondListing : person === 0 || person === 3 ? listing : null,
        ownerId: person % 2 ? staff.id : owner.id, closeOn: day(closeIn), notes: "Synthetic opportunity.",
        custom: person === 0 ? { closing_plan: "Review offer" } : {} });
    }
    const showing = await create(sql, { action:"lead.create",contactId:people[3],ownerId:owner.id,source:"Showing request",
      message:"Could we see Maple Court this week? We are ready to start touring.",listingId:listing });
    await sql`update crm.inquiries set showing_status='requested',preferred_at=${tomorrow} where id=${showing}`;
    const referral = await create(sql, { action: "lead.create", contactId: people[5], ownerId: staff.id, source: "Referral",
      message: "A colleague recommended your team. Could we discuss preparing our home for sale?" });
    await crmAction(sql, owner, { action: "lead.update", id: referral, ownerId: staff.id, state: "working", note: "Confirm the seller consultation date." });

    const tasks = [
      ["Call Jordan after the buyer consultation", 0, today], ["Confirm Juniper Lane walkthrough", 1, today],
      ["Review the short list of homes", 2, day(1)], ["Reply to the showing inquiry", 3, day(2)],
      ["Book an introduction with Casey", 5, day(5)],
    ] as const;
    for (const [title, person, dueOn] of tasks) {
      await create(sql, { action: "task.save", title, contactId: people[person], dealId: null, ownerId: person % 2 ? staff.id : owner.id, dueOn });
    }
    await crmAction(sql, owner, { action: "contact.note", id: people[0], note: "Jordan is available next week and wants an outline before the call." });
    const segment = await create(sql, { action: "segment.save", name: "Local market updates", filter: { tags: ["newsletter"], status: null } });
    const template = getId(await campaignAction(sql, owner, { action: "template.save", name: "First follow-up",
      subject: "Picking this up, {{first_name}}", html: "<p>Hi {{first_name}},</p><p>Thanks for getting in touch. Would you like to find a time to talk through next steps?</p><p>Avery<br>{{business_name}}</p>" }));
    const second = getId(await campaignAction(sql, owner, { action: "template.save", name: "A few days later",
      subject: "A quick check-in, {{first_name}}", html: "<p>Hi {{first_name}},</p><p>I wanted to see if there is anything else you need from us.</p>" }));
    const graph: Graph = { trigger: { kind: "manual" }, nodes: [
      { id: "start", kind: "start", next: "welcome" },
      { id: "welcome", kind: "email", templateId: template, next: "pause" },
      { id: "pause", kind: "delay", days: 3, next: "second" },
      { id: "second", kind: "email", templateId: second, next: "end" },
      { id: "end", kind: "end" },
    ] };
    const journey = getId(await campaignAction(sql, owner, { action: "journey.save", name: "New inquiry follow-up", graph }));
    await campaignAction(sql, owner, { action: "journey.publish", id: journey });
    await campaignAction(sql, owner, { action: "journey.enroll", id: journey, contactIds: [people[0]] });
    await campaignAction(sql, owner, { action: "journey.save", name: "Qualified deal check-in", graph: {
      trigger: { kind: "deal.stage", value: stages[1].id },
      nodes: [{ id: "start", kind: "start", next: "check" },
        { id: "check", kind: "if", condition: { kind: "tag", value: "referral" }, yes: "follow", no: "wait" },
        { id: "follow", kind: "email", templateId: template, next: "end" },
        { id: "wait", kind: "wait", event: "tag.added", days: 2, yes: "follow", no: "end" },
        { id: "end", kind: "end" }],
    } });
    await campaignAction(sql, owner, { action: "broadcast.save", name: "Local market update draft", segmentId: segment, templateId: template });
    return true;
  });
  if (seeded) await runWorker();
  console.log(seeded ? "Synthetic contacts, deals, tasks and campaigns loaded." : "Existing demo workspace preserved.");
} finally {
  await database().end();
}
