import { propertyAction } from "./properties";
import { permissionAction } from "./permission-import";
import type { Member } from "./auth";
import { requireManager, requireOwner } from "./auth";
import { UserError } from "./config";
import type { Tx } from "./db";
import { readContacts } from "./csv";
import { activeFields, normalizeFields, saveField } from "./fields-db";
import type { FieldValues } from "./fields";
import { leadAction } from "./leads";
import { tags as contactTags, type Action, type Contact, type contactInput } from "./domain";
import type { Settings } from "./schedule";
import type { z } from "zod";

export async function settings(sql: Tx) {
  const [row] = await sql<Settings[]>`select name, mailing_address, timezone, window_start, window_end, sending_days from crm.settings`;
  return row;
}
export async function contactById(sql: Tx, id: string) {
  const [row] = await sql<Contact[]>`select * from crm.contacts where id = ${id}`;
  if (!row) throw new UserError("Contact not found.", 404);
  return row;
}
export async function logActivity(sql: Tx, contactId: string, actorId: string | null, kind: string, title: string, detail = "") {
  await sql`insert into crm.activity (contact_id, actor_id, kind, title, detail)
    values (${contactId}, ${actorId}, ${kind}, ${title}, ${detail})`;
}
export async function writeEvent(sql: Tx, contactId: string, kind: string, detail: Parameters<Tx["json"]>[0]) {
  await sql`insert into crm.events (contact_id, kind, detail) values (${contactId}, ${kind}, ${sql.json(detail)}::jsonb)`;
}
export async function contactChanged(sql: Tx, before: Contact | null, after: Contact, emitTags = true) {
  const snapshot = (contact: Contact) => ({ status: contact.status, tags: contact.tags, opted_in: contact.opted_in, owner_id: contact.owner_id, source: contact.source, custom: contact.custom });
  const prior = before ? snapshot(before) : null;
  if (JSON.stringify(prior) !== JSON.stringify(snapshot(after))) {
    await writeEvent(sql, after.id, "contact.changed", { before: prior, after: snapshot(after) });
  }
  if (emitTags) {
    for (const tag of after.tags.filter((item) => !before?.tags.includes(item))) {
      await writeEvent(sql, after.id, "tag.added", { value: tag, eligibleAtEntry: after.opted_in && !!after.email && after.status !== "archived" });
    }
  }
}
export async function stopEnrollments(sql: Tx, where: { contactId?: string; enrollmentId?: string }, reason: string, actorId: string | null = null) {
  const condition = where.contactId
    ? sql`contact_id = ${where.contactId}` : sql`id = ${where.enrollmentId ?? null}`;
  const stopped = await sql<{ id: string; node_id: string }[]>`update crm.enrollments set status = 'stopped', paused_at = null, reason = ${reason}
    where status = 'active' and ${condition} returning id, node_id`;
  if (stopped.length) {
    await sql`insert into crm.journey_log ${sql(stopped.map((row) => ({
      enrollment_id: row.id, node_id: row.node_id, event: "stopped", detail: reason, actor_id: actorId,
    })))}`;
    await sql`update crm.outbox set state = case when first_attempt_at is null then 'cancelled' else 'review' end, note = ${reason}
      where enrollment_id in ${sql(stopped.map((item) => item.id))} and state = 'queued'`;
  }
}

export async function saveConsent(sql: Tx, contact: Contact, optedIn: boolean, source: string, effectiveAt: Date, actorId: string | null, confirmed = false, messageId: string | null = null) {
  if (!contact.email) throw new UserError("Add an email address before recording marketing permission.");
  if (optedIn && contact.status === "archived") throw new UserError("Restore the contact before recording permission.");
  if (optedIn) {
    if ((await sql`select 1 from crm.suppression where email=${contact.email}`).length) {
      throw new UserError("This address is suppressed and cannot be opted in.");
    }
    const [newer] = await sql`select 1 from crm.consent_history where email=${contact.email}
      and (effective_at>${effectiveAt} or (not opted_in and recorded_at>=${effectiveAt})) limit 1`;
    if (newer) throw new UserError("This permission is older than a newer preference. Use fresh, verifiable consent.");
  }
  await sql`insert into crm.consent_history (contact_id, email, opted_in, source, effective_at, actor_id, message_id)
    values (${contact.id}, ${contact.email}, ${optedIn}, ${source}, ${effectiveAt}, ${actorId}, ${messageId})`;
  const [saved] = await sql<Contact[]>`update crm.contacts set opted_in = ${optedIn} where id = ${contact.id} returning *`;
  await contactChanged(sql, contact, saved);
  await logActivity(sql, contact.id, actorId, "consent", optedIn ? "Marketing permission recorded" : "Marketing email opted out", source);
  if (confirmed && !contact.opted_in) await writeEvent(sql, contact.id, "consent.confirmed", {});
  if (!optedIn) await stopMarketingForContact(sql, contact.id, "Marketing permission was withdrawn.");
}

async function stopMarketingForContact(sql: Tx, contactId: string, reason: string) {
  await stopEnrollments(sql, { contactId }, reason);
  await sql`update crm.outbox set state = case when first_attempt_at is null then 'cancelled' else 'review' end, note = ${reason}
    where contact_id = ${contactId} and kind in ('journey','broadcast','confirmation') and state = 'queued'`;
}

async function saveContact(sql: Tx, input: z.infer<typeof contactInput>, member: Member) {
  const { name, email, phone, companyId, status, tags } = input;
  const before = input.id ? await contactById(sql, input.id) : null;
  if (before?.merged_into_id) throw new UserError("Open the contact this record was merged into.");
  const ownerId = input.ownerId === undefined ? before?.owner_id ?? null : input.ownerId;
  const source = input.source ?? before?.source ?? "";
  await checkAssignee(sql, ownerId, before?.owner_id);
  const custom = input.custom ? normalizeFields(await activeFields(sql,"contact"),input.custom,before?.custom) : before?.custom ?? {};
  const changedEmail = before && before.email !== email;
  const [saved] = before
    ? await sql<Contact[]>`update crm.contacts set name = ${name}, email = ${email}, phone = ${phone},
        company_id = ${companyId}, status = ${status}, tags = ${sql.array(tags)}, opted_in = ${!changedEmail && before.opted_in},
        owner_id = ${ownerId}, source = ${source}, custom = ${sql.json(custom)}
        where id = ${before.id} returning *`
    : await sql<Contact[]>`insert into crm.contacts (name,email,phone,company_id,status,tags,owner_id,source,custom)
        values (${name},${email},${phone},${companyId},${status},${sql.array(tags)},${ownerId},${source},${sql.json(custom)}) returning *`;
  await contactChanged(sql, before, saved);
  await logActivity(sql, saved.id, member.id, "contact", before ? "Contact updated" : "Contact added");
  if (changedEmail || status === "archived") {
    await stopMarketingForContact(sql, saved.id, changedEmail ? "The contact's email address changed." : "The contact was archived.");
  }
  return { id: saved.id };
}

export async function checkAssignee(sql: Tx, id: string | null, current?: string | null) {
  if (!id || id === current) return;
  const [assignee] = await sql`select id from crm.members where id = ${id} and active`;
  if (!assignee) throw new UserError("Choose an active teammate.");
}

async function mergeContacts(sql: Tx, member: Member, sourceId: string, targetId: string) {
  requireManager(member);
  if (sourceId === targetId) throw new UserError("Choose a different duplicate contact.");
  const source = await contactById(sql, sourceId);
  const target = await contactById(sql, targetId);
  if (source.merged_into_id || target.status === "archived") throw new UserError("Choose an unmerged record and an active primary contact.");
  await stopMarketingForContact(sql, sourceId, "Duplicate contact merged.");
  if (source.opted_in) {
    await sql`insert into crm.consent_history (contact_id,email,opted_in,source,effective_at,actor_id)
      values (${sourceId},${source.email},false,'Duplicate contact merged',now(),${member.id})`;
  }
  await sql`update crm.contacts set merged_into_id = ${targetId}, status = 'archived', opted_in = false
    where id = ${sourceId} or merged_into_id = ${sourceId}`;
  await sql`update crm.contacts set phone = ${target.phone || source.phone}, company_id = ${target.company_id ?? source.company_id},
    custom = ${sql.json({ ...source.custom, ...target.custom })} where id = ${targetId}`;
  await sql`update crm.inquiries set contact_id = ${targetId} where contact_id = ${sourceId}`;
  await sql`update crm.deals set contact_id = ${targetId} where contact_id = ${sourceId}`;
  await sql`update crm.tasks set contact_id = ${targetId} where contact_id = ${sourceId}`;
  await logActivity(sql, targetId, member.id, "contact", "Duplicate contact merged", source.name + (source.email ? " · " + source.email : ""));
  return { id: targetId };
}

export async function crmAction(sql: Tx, member: Member, input: Action) {
  switch (input.action) {
    case "contact.save":
      return saveContact(sql, input.contact, member);
    case "contact.note":
      await contactById(sql, input.id);
      await logActivity(sql, input.id, member.id, "note", "Note added", input.note);
      return {};
    case "contact.activity": {
      const contact = await contactById(sql, input.id);
      if (contact.merged_into_id) throw new UserError("Open the primary contact to log an activity.");
      await logActivity(sql, input.id, member.id, input.kind, input.title, input.note);
      return {};
    }
    case "contact.merge":
      return mergeContacts(sql, member, input.sourceId, input.targetId);
    case "contact.bulk": {
      requireManager(member);
      const updated = await sql<Contact[]>`select * from crm.contacts where id in ${sql([...new Set(input.ids)])} and status <> 'archived'`;
      if (input.change.kind === "owner") await checkAssignee(sql, input.change.ownerId);
      for (const contact of updated) {
        const [saved] = input.change.kind === "owner"
          ? await sql<Contact[]>`update crm.contacts set owner_id = ${input.change.ownerId} where id = ${contact.id} returning *`
          : await sql<Contact[]>`update crm.contacts set tags = ${sql.array(contactTags.parse([...new Set([...contact.tags,...input.change.tags])]))}
            where id = ${contact.id} returning *`;
        await contactChanged(sql, contact, saved);
        await logActivity(sql, contact.id, member.id, "contact", input.change.kind === "owner" ? "Contact owner updated" : "Contact tags updated");
      }
      return { updated: updated.length };
    }
    case "field.save":
      return saveField(sql, member, input);
    case "listing.save":
    case "openHouse.save":
    case "showing.save":
      return propertyAction(sql, member, input);
    case "permission.preview":
    case "permission.import":
      return permissionAction(sql, member, input);
    case "lead.create":
    case "lead.update":
    case "lead.convert":
    case "lead.verifyProperty":
      return leadAction(sql, member, input);
    case "contact.consent": {
      requireManager(member);
      const contact = await contactById(sql, input.id);
      const selected = new Date(input.effectiveOn + "T00:00:00Z");
      if (selected.getTime() > Date.now()) throw new UserError("Use today’s date or an earlier date.");
      await saveConsent(sql, contact, input.optedIn, input.source, selected, member.id);
      return {};
    }
    case "company.save": {
      const { id, name, website, notes } = input;
      const [prior] = id ? await sql<{ custom: FieldValues }[]>`select custom from crm.companies where id = ${id}` : [];
      if (id && !prior) throw new UserError("Company not found.", 404);
      const custom = input.custom ? normalizeFields(await activeFields(sql,"company"),input.custom,prior?.custom) : prior?.custom ?? {};
      const [row] = id
        ? await sql`update crm.companies set name = ${name}, website = ${website}, notes = ${notes}, custom = ${sql.json(custom)} where id = ${id} returning id`
        : await sql`insert into crm.companies (name,website,notes,custom) values (${name},${website},${notes},${sql.json(custom)}) returning id`;
      return { id: row.id };
    }
    case "stage.save": {
      requireManager(member);
      const { id, name, position, outcome } = input;
      const [prior] = id ? await sql`select outcome, probability from crm.stages where id = ${id}` : [];
      if (id && !prior) throw new UserError("Stage not found.", 404);
      if (id && prior && prior.outcome !== outcome && (await sql`select 1 from crm.deals where stage_id = ${id} limit 1`).length)
        throw new UserError("Move the deals to another stage before changing this stage’s outcome.");
      const probability = outcome === "won" ? 100 : outcome === "lost" ? 0 : input.probability ?? prior?.probability ?? 50;
      const [row] = id
        ? await sql`update crm.stages set name = ${name}, position = ${position}, outcome = ${outcome}, probability = ${probability} where id = ${id} returning id`
        : await sql`insert into crm.stages (name,position,outcome,probability,pipeline) values (${name},${position},${outcome},${probability},${input.pipeline ?? "buyer"}) returning id`;
      return { id: row.id };
    }
    case "deal.save":
    case "deal.stage": {
      const [prior] = input.id ? await sql`select d.*, s.outcome, s.pipeline from crm.deals d join crm.stages s on s.id = d.stage_id where d.id = ${input.id}` : [];
      if (input.id && !prior) throw new UserError("Deal not found.", 404);
      const [stage] = await sql`select name, outcome, pipeline from crm.stages where id = ${input.stageId}`;
      if (!stage) throw new UserError("Choose an existing stage.");
      if (prior && prior.pipeline !== stage.pipeline) throw new UserError("Choose a stage in this deal’s pipeline.");
      const closedAt = stage.outcome === "open" ? null : stage.outcome === prior?.outcome ? prior.closed_at : new Date();
      const lossReason = stage.outcome === "lost" ? (input.action === "deal.save" ? input.lossReason ?? prior?.loss_reason ?? "" : prior?.loss_reason ?? "") : "";
      let [deal] = [prior];
      if (input.action === "deal.stage") {
        if (prior.stage_id === input.stageId) return { id: input.id };
        [deal] = await sql`update crm.deals set stage_id = ${input.stageId}, updated_at = now(),
          closed_at = ${closedAt}, loss_reason = ${lossReason} where id = ${input.id} returning *`;
      } else {
        const { title, notes, contactId, stageId, amountCents, ownerId, closeOn } = input;
        const listingId = input.listingId === undefined ? prior?.listing_id ?? null : input.listingId;
        const contact = await contactById(sql, contactId);
        if (contact.status === "archived" && contactId !== prior?.contact_id) throw new UserError("Choose an active contact.");
        await checkAssignee(sql, ownerId, prior?.owner_id);
        const custom = input.custom ? normalizeFields(await activeFields(sql,"deal"),input.custom,prior?.custom) : prior?.custom ?? {};
        [deal] = input.id
          ? await sql`update crm.deals set title = ${title}, notes = ${notes}, contact_id = ${contactId}, stage_id = ${stageId},
              amount_cents = ${amountCents}, owner_id = ${ownerId}, close_on = ${closeOn}, updated_at = now(),
              closed_at = ${closedAt}, loss_reason = ${lossReason}, custom = ${sql.json(custom)}, listing_id = ${listingId} where id = ${input.id} returning *`
          : await sql`insert into crm.deals (title,notes,contact_id,stage_id,amount_cents,owner_id,close_on,closed_at,loss_reason,custom,listing_id)
              values (${title},${notes},${contactId},${stageId},${amountCents},${ownerId},${closeOn},${closedAt},${lossReason},${sql.json(custom)},${listingId}) returning *`;
        if (prior && prior.contact_id !== deal.contact_id) {
          await sql`update crm.tasks set contact_id = ${deal.contact_id} where deal_id = ${deal.id}`;
        }
      }
      await logActivity(sql, deal.contact_id, member.id, "deal", prior ? "Deal updated" : "Deal opened", deal.title + " · " + stage.name);
      if (!prior || prior.stage_id !== deal.stage_id || prior.contact_id !== deal.contact_id) {
        if (stage.outcome === "won") {
          const person = await contactById(sql,deal.contact_id);
          if (person.status !== "archived" && !person.tags.includes("past-client") && person.tags.length < 30) {
            const [tagged] = await sql<Contact[]>`update crm.contacts set tags=array_append(tags,'past-client') where id=${person.id} returning *`;
            await contactChanged(sql,person,tagged);
          }
        }
        const contact = await contactById(sql, deal.contact_id);
        await writeEvent(sql, deal.contact_id, "deal.stage", { value: deal.stage_id, dealId: deal.id,
          eligibleAtEntry: contact.opted_in && !!contact.email && contact.status !== "archived" });
      }
      return { id: deal.id };
    }
    case "task.save": {
      const { id, title, dealId, ownerId, dueOn } = input;
      const [prior] = id ? await sql`select owner_id,kind from crm.tasks where id = ${id}` : [];
      if (id && !prior) throw new UserError("Task not found.", 404);
      let contactId = input.contactId;
      if (dealId) {
        const [deal] = await sql`select contact_id from crm.deals where id = ${dealId}`;
        if (!deal || (contactId && deal.contact_id !== contactId)) throw new UserError("Choose the contact attached to this deal.");
        contactId = deal.contact_id;
      }
      await checkAssignee(sql, ownerId, prior?.owner_id);
      const kind = input.kind ?? prior?.kind ?? "task";
      const [task] = id
        ? await sql`update crm.tasks set title = ${title}, contact_id = ${contactId}, deal_id = ${dealId},
            owner_id = ${ownerId}, due_on = ${dueOn}, kind = ${kind} where id = ${id} returning id`
        : await sql`insert into crm.tasks (title,contact_id,deal_id,owner_id,due_on,kind) values (${title},${contactId},${dealId},${ownerId},${dueOn},${kind}) returning id`;
      if (contactId) await logActivity(sql, contactId, member.id, "task", id ? "Task updated" : "Task added", title);
      return { id: task.id };
    }
    case "task.done": {
      const [task] = await sql`update crm.tasks set done_at = ${input.done ? new Date() : null} where id = ${input.id} returning title, contact_id`;
      if (!task) throw new UserError("Task not found.", 404);
      if (task.contact_id) await logActivity(sql, task.contact_id, member.id, "task", input.done ? "Task completed" : "Task reopened", task.title);
      return {};
    }
    case "segment.save": {
      const { id, name } = input;
      const filter = { ...input.filter };
      if (filter.customEquals) {
        const pair = filter.customEquals;
        const normalized = normalizeFields(await activeFields(sql,"contact"),{ [pair.key]: pair.value });
        filter.customEquals = { key: pair.key, value: normalized[pair.key] ?? null };
      }
      const [row] = id
        ? await sql`update crm.segments set name = ${name}, filter = ${sql.json(filter)} where id = ${id} returning id`
        : await sql`insert into crm.segments (name, filter) values (${name}, ${sql.json(filter)}) returning id`;
      if (!row) throw new UserError("Segment not found.", 404);
      return { id: row.id };
    }
    case "csv.preview":
    case "csv.import": {
      const [existing, companies, custom] = await Promise.all([
        sql<{ email: string; phone: string }[]>`select email,phone from crm.contacts`,
        sql<{ id: string; name: string }[]>`select id,name from crm.companies`,
        activeFields(sql,"contact"),
      ]);
      const result = readContacts(input.csv, existing, input.mapping, { companies, custom });
      if (input.action === "csv.preview") return result;
      let imported = 0;
      for (const row of result.rows) {
        if (row.status !== "ready" || !row.contact) continue;
        await saveContact(sql, row.contact, member);
        imported++;
      }
      return { ...result, imported };
    }
    case "settings.save": {
      requireOwner(member);
      const { name, mailingAddress, timeZone, start, end, days } = input.settings;
      await sql`update crm.settings set name = ${name}, mailing_address = ${mailingAddress}, timezone = ${timeZone},
        window_start = ${start}, window_end = ${end}, sending_days = ${sql.array([...new Set(days)])}::smallint[]`;
      return {};
    }
    case "member.save": {
      requireOwner(member);
      const [row] = await sql`insert into crm.members (id,name,role,active)
        values (${input.id}, ${input.name}, ${input.role}, ${input.active})
        on conflict (id) do update set name = excluded.name, role = excluded.role, active = excluded.active
        where crm.members.role <> 'owner' returning id`;
      if (!row) throw new UserError("The owner’s access cannot be edited here.");
      return {};
    }
  }
}
