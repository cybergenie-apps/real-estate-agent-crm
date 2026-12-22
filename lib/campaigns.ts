import { createHash } from "node:crypto";
import type { Member } from "./auth";
import { requireManager } from "./auth";
import { demoMode, emailMode, UserError } from "./config";
import { cleanHtml, makeToken, mergeTemplate, needsProperty, plainMail, readToken } from "./content";
import { queueContactEmail } from "./contact-email";
import { contactById, settings } from "./crm";
import type { Tx } from "./db";
import { graphProblem, matchesSegment, type Action, type Contact, type Graph, type PublishedGraph, type SegmentFilter, type TemplateContent } from "./domain";
import { enqueue, enqueueMarketing } from "./outbox";
import { conditionMatches } from "./journey-conditions";
import { journal, runAction } from "./journey-runs";
import { campaignReport, deliveryReviews } from "./campaign-report";
import { reviewInbound, replyToInbound, simulateInbound } from "./resend-events";
import type { Settings } from "./schedule";
import { broadcastCapacity, releaseUnusedReservations } from "./email-capacity";
import { matchesProperty, propertyContext, storedScope } from "./properties";

export type Template = TemplateContent & { id: string; name: string };
export type Journey = { id: string; name: string; status: "draft"|"active"|"paused"; draft: Graph; current_version_id: string | null; activated_at: Date | null };
type Broadcast = { id: string; name: string; segment_id: string; template_id: string; status: "draft"|"approved"|"cancelled"; listing_id: string | null; open_house_id: string | null };

async function getTemplate(sql: Tx, id: string) {
  const [template] = await sql<Template[]>`select id, name, subject, html from crm.templates where id = ${id}`;
  if (!template) throw new UserError("Email template not found.", 404);
  return template;
}

async function freezeTemplate(sql: Tx, id: string) {
  const template = await getTemplate(sql, id);
  const [latest] = await sql<(TemplateContent & { id: string; revision: number })[]>`select id, subject, html, revision from crm.template_versions
    where template_id = ${id} order by revision desc limit 1`;
  if (latest?.subject === template.subject && latest.html === template.html) {
    return { subject: latest.subject, html: latest.html, versionId: latest.id };
  }
  const [version] = await sql<{ id: string }[]>`insert into crm.template_versions (template_id,revision,subject,html)
    values (${id},${(latest?.revision ?? 0) + 1},${template.subject},${template.html}) returning id`;
  return { subject: template.subject, html: template.html, versionId: version.id };
}
async function getFilter(sql: Tx, id: string) {
  const [segment] = await sql<{ filter: SegmentFilter }[]>`select filter from crm.segments where id = ${id}`;
  if (!segment) throw new UserError("Select an existing saved segment.");
  return segment.filter;
}
async function getJourney(sql: Tx, id: string) {
  const [journey] = await sql<Journey[]>`select * from crm.journeys where id = ${id}`;
  if (!journey) throw new UserError("Journey not found.", 404);
  return journey;
}

function requireEmail(config: Settings) {
  if (emailMode() === "disabled") throw new UserError("Configure email delivery before approving a send or activating enrollment.");
  if (!config.mailing_address.trim()) throw new UserError("Add the business mailing address in Settings before sending.");
}

async function ensureStage(sql: Tx, value: string) {
  const [stage] = await sql`select id from crm.stages where id = ${value}`;
  if (!stage) throw new UserError("Select a pipeline stage.");
}

async function publishJourney(sql: Tx, id: string, now: Date) {
  const config = await settings(sql);
  requireEmail(config);
  const journey = await getJourney(sql, id);
  const issue = graphProblem(journey.draft);
  if (issue) throw new UserError(issue);
  const published: PublishedGraph = { ...journey.draft, templates: {} };
  if (published.property) published.propertyContext = await propertyContext(sql,published.property,config.timezone);
  if (published.trigger.kind === "segment") published.segment = await getFilter(sql, published.trigger.value);
  if (published.trigger.kind === "deal.stage") await ensureStage(sql, published.trigger.value);
  if (published.exit?.kind === "stage") await ensureStage(sql,published.exit.value);
  for (const node of published.nodes) {
    if (node.kind === "email" && !published.templates[node.templateId]) {
      const template = await freezeTemplate(sql,node.templateId);
      if (needsProperty(template,published.propertyContext)) throw new UserError("Bind the journey to the listing or open house used by its template.");
      published.templates[node.templateId] = template;
    }
    if (node.kind === "if" && node.condition.kind === "stage") await ensureStage(sql, node.condition.value);
    if (node.kind === "task" && node.ownerId && !(await sql`select 1 from crm.members where id=${node.ownerId} and active`).length)
      throw new UserError("Each task step needs an active teammate or an unassigned owner.");
    if (node.kind === "wait" && node.event === "email.clicked" && !demoMode() && process.env.EMAIL_TRACKING_ENABLED !== "true")
      throw new UserError("Enable and verify click tracking before publishing a click-wait step.");
  }
  const [same] = await sql<{ id: string }[]>`select id from crm.journey_versions
    where id = ${journey.current_version_id} and graph = ${sql.json(published)}::jsonb`;
  if (same && journey.status !== "draft") return { id, versionId: same.id };
  const [version] = same ? [same] : await sql<{ id: string }[]>`insert into crm.journey_versions (journey_id,revision,graph)
    values (${id}, (select coalesce(max(revision),0) + 1 from crm.journey_versions where journey_id = ${id}),
     ${sql.json(published)}::jsonb) returning id`;
  const paused = journey.status === "paused";
  await sql`update crm.journeys set status = ${paused ? "paused" : "active"}, current_version_id = ${version.id},
    activated_at = ${paused ? journey.activated_at : now} where id = ${id}`;
  return { id, versionId: version.id };
}

export async function enroll(sql: Tx, journey: Pick<Journey, "id" | "current_version_id">, graph: Graph, contactId: string, now: Date,
  event?: {id:string; dealId?:string}) {
  const start = graph.nodes.find((node) => node.kind === "start");
  if (!start || !journey.current_version_id) return false;
  if (graph.property && !(await matchesProperty(sql,contactId,graph.property,event ? {eventId:event.id} : undefined))) return false;
  const [row] = await sql`insert into crm.enrollments (journey_id,version_id,contact_id,event_id,node_id,due_at,created_at,deal_id)
    values (${journey.id},${journey.current_version_id},${contactId},${event?.id ?? null},${start.id},${now},${now},${event?.dealId ?? null})
    on conflict do nothing returning id`;
  if (row) await journal(sql,row.id,start.id,"enrolled",event ? "CRM trigger" : "Manual enrollment",now);
  return !!row;
}

export async function eligibility(sql: Tx, contact: Contact) {
  if (contact.status === "archived") return "Archived";
  if (!contact.email) return "No email address";
  if ((await sql`select 1 from crm.suppression where email = ${contact.email}`).length) return "Suppressed";
  if (!contact.opted_in) return "No marketing permission";
  return "Eligible";
}

async function audience(sql: Tx, id: string, scheduledAt: string | null, now: Date) {
  const [broadcast] = await sql<Broadcast[]>`select * from crm.broadcasts where id = ${id} and status = 'draft'`;
  if (!broadcast) throw new UserError("Choose a draft broadcast.");
  const filter = await getFilter(sql, broadcast.segment_id);
  const template = await getTemplate(sql, broadcast.template_id);
  const config = await settings(sql);
  const scope = storedScope(broadcast);
  const property = scope ? await propertyContext(sql,scope,config.timezone) : undefined;
  if (needsProperty(template,property)) throw new UserError("Bind the broadcast to the listing or open house used by its template.");
  const capacity = await broadcastCapacity(sql,now,scheduledAt ? new Date(scheduledAt) : now,config);
  const candidates = await sql<(Contact & { suppressed: boolean; reserved: boolean; property_verified:boolean })[]>`select c.*, s.email is not null as suppressed,
      ${scope ? sql`exists(select 1 from crm.verified_property_inquiries v where v.contact_id=c.id
        and ${scope.kind === "listing" ? sql("listing_id") : sql("open_house_id")}=${scope.id})` : sql`true`} as property_verified,
      exists(select 1 from crm.marketing_slots m join crm.outbox o on o.id=m.message_id
        where m.day=${capacity.local} and m.recipient=c.email and (o.first_attempt_at is not null or o.state in ('queued','sending'))) as reserved
    from crm.contacts c left join crm.suppression s on s.email = c.email
    where ${scope ? sql`exists (select 1 from crm.inquiries i where i.contact_id=c.id
      and ${scope.kind === "listing" ? sql("listing_id") : sql("open_house_id")}=${scope.id})` : sql`true`}
    order by c.created_at, c.id`;
  const entries = candidates.filter((contact) => matchesSegment(contact, filter)).map((contact) => ({
    id: contact.id, name: contact.name, email: contact.email,
    reason: !contact.email ? "No email address" : contact.suppressed ? "Suppressed" : !contact.property_verified ? "Property association unverified"
      : !contact.opted_in ? "No marketing permission" : contact.reserved ? "Already scheduled or attempted that day" : "Eligible",
  }));
  const eligible = entries.filter((entry) => entry.reason === "Eligible");
  const fingerprint = createHash("sha256").update(JSON.stringify({ broadcast,filter,template,entries,scheduledAt,config,property,
    day:capacity.day,cutoff:capacity.last })).digest("hex");
  return { config, template, property, candidates, entries, eligible, fingerprint, ...capacity };
}

export async function campaignAction(sql: Tx, member: Member, input: Action, now = new Date()) {
  switch (input.action) {
    case "template.save": {
      const html = cleanHtml(input.html);
      if (!html.replace(/<[^>]*>/g, "").trim()) throw new UserError("Write the email body before saving.");
      const { id, name, subject } = input;
      const [row] = id
        ? await sql`update crm.templates set name = ${name}, subject = ${subject}, html = ${html} where id = ${id} returning id`
        : await sql`insert into crm.templates (name,subject,html) values (${name},${subject},${html}) returning id`;
      if (!row) throw new UserError("Template not found.", 404);
      return { id: row.id };
    }
    case "template.preview":
    case "template.test": {
      const template = await getTemplate(sql, input.id);
      const contact = await contactById(sql, input.contactId);
      const config = await settings(sql);
      const property = input.property ? await propertyContext(sql,input.property,config.timezone) : undefined;
      if (needsProperty(template,property)) throw new UserError("Choose the listing or open house used by this email.");
      const content = mergeTemplate(template, contact, config.name, property);
      if (input.action === "template.preview") return content;
      requireManager(member);
      requireEmail(config);
      const allow = (process.env.EMAIL_TEST_RECIPIENTS ?? "").toLowerCase().split(",").map((value) => value.trim());
      if (!allow.includes(input.recipient)) throw new UserError("Choose an address listed in EMAIL_TEST_RECIPIENTS.");
      await enqueue(sql, { kind: "test", now, mail: {
        ...plainMail(input.recipient, "[Test] " + content.subject, ""), text: undefined, html: content.html,
      } });
      return {};
    }
    case "journey.save": {
      const { id, name, graph } = input;
      const [row] = id
        ? await sql`update crm.journeys set name = ${name}, draft = ${sql.json(graph)}::jsonb where id = ${id} returning id`
        : await sql`insert into crm.journeys (name,draft) values (${name},${sql.json(graph)}::jsonb) returning id`;
      if (!row) throw new UserError("Journey not found.", 404);
      return { id: row.id };
    }
    case "journey.publish":
      requireManager(member);
      return publishJourney(sql, input.id, now);
    case "journey.pause": {
      requireManager(member);
      const journey = await getJourney(sql, input.id);
      if (!journey.current_version_id) throw new UserError("Publish this journey first.");
      if (!input.paused) requireEmail(await settings(sql));
      await sql`update crm.journeys set status = ${input.paused ? "paused" : "active"},
        activated_at = case when status = 'paused' and ${!input.paused} then ${now} else activated_at end where id = ${input.id}`;
      return {};
    }
    case "journey.enroll": {
      requireManager(member);
      requireEmail(await settings(sql));
      const journey = await getJourney(sql, input.id);
      if (journey.status !== "active") throw new UserError("Activate the journey first.");
      const [version] = await sql<{ graph: PublishedGraph }[]>`select graph from crm.journey_versions where id = ${journey.current_version_id}`;
      let enrolled = 0;
      for (const contactId of new Set(input.contactIds)) {
        const contact = await contactById(sql, contactId);
        if (await eligibility(sql, contact) !== "Eligible" || (version.graph.exit && await conditionMatches(sql,contact,version.graph.exit))) continue;
        if (await enroll(sql, journey, version.graph, contactId, now)) enrolled++;
      }
      return { enrolled, skipped: new Set(input.contactIds).size - enrolled };
    }
    case "broadcast.save": {
      const { id, segmentId, templateId, name, property } = input;
      const listing = property?.kind === "listing" ? property.id : null;
      const openHouse = property?.kind === "open-house" ? property.id : null;
      const [row] = id
        ? await sql`update crm.broadcasts set name = ${name}, segment_id = ${segmentId}, template_id = ${templateId}, listing_id=${listing}, open_house_id=${openHouse}
          where id = ${id} and status = 'draft' returning id`
        : await sql`insert into crm.broadcasts (name,segment_id,template_id,listing_id,open_house_id) values (${name},${segmentId},${templateId},${listing},${openHouse}) returning id`;
      if (!row) throw new UserError("Only draft broadcasts can be edited.");
      return { id: row.id };
    }
    case "broadcast.preview":
    case "broadcast.approve": {
      if (input.action === "broadcast.approve") {
        requireManager(member);
        await releaseUnusedReservations(sql);
      }
      const view = await audience(sql, input.id, input.scheduledAt, now);
      if (input.action === "broadcast.preview") {
        return { entries: view.entries, total: view.eligible.length, first: view.first, last: view.last, available: view.available, quotaDay: view.day,
          previewToken: makeToken({ purpose: "broadcast", change: input.id, fingerprint: view.fingerprint,
            issuedAt: now.getTime(), expiresAt: now.getTime() + 30 * 60_000 }) };
      }
      requireEmail(view.config);
      const approval = readToken(input.previewToken, "broadcast", now.getTime());
      if (approval.change !== input.id || approval.fingerprint !== view.fingerprint) {
        throw new UserError("The audience or draft changed. Review a fresh preview before approving.");
      }
      if (!view.eligible.length) throw new UserError("There are no eligible contacts to send to.");
      if (view.eligible.length > view.available) throw new UserError("The audience exceeds the available quota or sending window. Choose a smaller audience or a later date.");
      const version = await freezeTemplate(sql, view.template.id);
      const eligibleIds = new Set(view.eligible.map((recipient) => recipient.id));
      for (const contact of view.candidates) {
        if (!eligibleIds.has(contact.id)) continue;
        const messageId = await enqueueMarketing(sql, { kind: "broadcast", contact, broadcastId: input.id, now, due: view.first,
          template:version,config:view.config,property:view.property });
        if (!messageId) throw new UserError("This broadcast is already scheduled. Reload the workspace.");
        await sql`insert into crm.email_slots (day,message_id) values (${view.day},${messageId})`;
        await sql`insert into crm.marketing_slots (day,recipient,message_id) values (${view.local},${contact.email},${messageId})`;
      }
      await sql`update crm.broadcasts set status = 'approved', version_id = ${version.versionId}, approved_at = ${now},
        approved_by = ${member.id}, scheduled_at = ${view.first}, send_by = ${view.last},
        audience = ${sql.json(view.entries)}::jsonb where id = ${input.id}`;
      return {};
    }
    case "broadcast.cancel":
      requireManager(member);
      await sql`update crm.broadcasts set status = 'cancelled' where id = ${input.id} and status = 'approved'`;
      await sql`update crm.outbox set state = case when first_attempt_at is null then 'cancelled' else 'review' end, note = 'Broadcast cancelled.'
        where broadcast_id = ${input.id} and state in ('queued','sending')
        and (state = 'queued' or claim_expires_at <= now())`;
      return {};
    case "journey.simulate":
    case "journey.runs":
    case "journey.runLog":
    case "journey.runControl":
      return runAction(sql,member,input,now);
    case "campaign.report":
      return campaignReport(sql,input.entity,input.id,input.search,input.page);
    case "outbox.reviews":
      requireManager(member);
      return deliveryReviews(sql,input.search,input.page);
    case "campaign.duplicate": {
      const [row] = input.entity === "journey"
        ? await sql`insert into crm.journeys (name,draft) select left(name,110) || ' (copy)',draft from crm.journeys where id=${input.id} returning id`
        : input.entity === "broadcast"
          ? await sql`insert into crm.broadcasts (name,segment_id,template_id,listing_id,open_house_id)
            select left(name,110) || ' (copy)',segment_id,template_id,listing_id,open_house_id from crm.broadcasts where id=${input.id} returning id`
          : await sql`insert into crm.templates (name,subject,html)
            select left(name,110) || ' (copy)',subject,html from crm.templates where id=${input.id} returning id`;
      if (!row) throw new UserError("Campaign draft not found.",404);
      return { id:row.id };
    }
    case "contact.email":
      return queueContactEmail(sql,member,input,now);
    case "inbound.review":
      await reviewInbound(sql, input.id, input.stop);
      return {};
    case "inbound.reply":
      await replyToInbound(sql, input.id, input.body, member.id, now, input.intentId);
      return {};
    case "outbox.resolve": {
      requireManager(member);
      const [prior] = await sql<{provider_id:string|null;accepted_at:Date|null}[]>`select provider_id,accepted_at
        from crm.outbox where id=${input.id} and state='review'`;
      if (!prior) throw new UserError("This message does not need review.");
      if (prior.provider_id && input.providerId && prior.provider_id !== input.providerId) throw new UserError("Use the provider ID already recorded for this message.");
      if (prior.accepted_at && !input.providerId) throw new UserError("Provider acceptance is already recorded. Verify the recorded outcome.");
      await sql`update crm.outbox set state = ${input.providerId ? "accepted" : "failed"},
          provider_id = coalesce(provider_id,${input.providerId}), accepted_at = coalesce(accepted_at,${input.providerId ? now : null}),
          note = ${input.providerId ? "Provider receipt verified by staff." : "Closed by staff after checking Resend."}
        where id = ${input.id} and state = 'review'`;
      return {};
    }
    case "demo.reply":
      if (!demoMode()) throw new UserError("Demo mode is unavailable.", 404);
      await simulateInbound(sql, input.id, now);
      return {};
  }
}
