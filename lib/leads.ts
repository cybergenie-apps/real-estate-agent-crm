import { requireManager, type Member } from "./auth";
import { UserError } from "./config";
import { checkAssignee, contactById, crmAction, logActivity } from "./crm";
import type { Tx } from "./db";
import type { Action, Contact, VisitorRole } from "./domain";

async function createFollowUp(sql: Tx, contact: Contact, ownerId: string | null) {
  const [task] = await sql<{id: string}[]>`insert into crm.tasks (contact_id,title,owner_id,due_on)
    values (${contact.id}, ${"Follow up with " + contact.name.slice(0, 98)}, ${ownerId},
      (now() at time zone (select timezone from crm.settings))::date) returning id`;
  return task.id;
}

export async function createInquiry(sql: Tx, contact: Contact, options: {
  source: string; message: string; ownerId: string | null; email: string; submissionId?: string; actorId?: string;
  listingId?: string | null; openHouseId?: string | null; preferredAt?: string | null;
  visitorRole?: VisitorRole | null; hasAgent?: boolean | null;
}) {
  const { source, message, ownerId, email, submissionId, actorId, listingId, openHouseId, preferredAt, visitorRole, hasAgent } = options;
  const taskId = await createFollowUp(sql, contact, ownerId);
  const evidence = listingId ? (actorId ? "member" : "reported") : null;
  const [inquiry] = await sql`insert into crm.inquiries (contact_id,message,source,owner_id,original_email,submission_id,task_id,listing_id,open_house_id,preferred_at,showing_status,visitor_role,visitor_has_agent,
      property_evidence,property_verified_at,property_verified_by)
    values (${contact.id},${message},${source},${ownerId},${email},${submissionId ?? null},${taskId},
      ${listingId ?? null},${openHouseId ?? null},${preferredAt ?? null},${preferredAt ? "requested" : null},${visitorRole ?? null},${hasAgent ?? null},
      ${evidence},case when ${evidence === "member"} then now() end,${listingId ? actorId ?? null : null}) returning id`;
  await logActivity(sql, contact.id, actorId ?? null, "inquiry", source, message);
  return { id: String(inquiry.id) };
}

type LeadAction = Extract<Action,{action: "lead.create"|"lead.update"|"lead.convert"|"lead.verifyProperty"}>;
export async function leadAction(sql: Tx, member: Member, input: LeadAction) {
  if (input.action === "lead.create") {
    const contact = await contactById(sql, input.contactId);
    if (contact.status === "archived") throw new UserError("Choose an active contact.");
    await checkAssignee(sql, input.ownerId);
    return createInquiry(sql, contact, { ...input, email: contact.email, actorId: member.id });
  }
  if (input.action === "lead.verifyProperty") {
    requireManager(member);
    const [lead] = await sql`select contact_id,exists(select 1 from crm.verified_property_inquiries v where v.id=i.id) as verified
      from crm.inquiries i where i.id=${input.id} and listing_id is not null`;
    if (!lead) throw new UserError("Choose an inquiry linked to a property.",404);
    if (!lead.verified) {
      await sql`update crm.inquiries set property_evidence='manager',property_verified_at=now(),property_verified_by=${member.id} where id=${input.id}`;
      await logActivity(sql, lead.contact_id, member.id, "inquiry", "Property association verified", input.id + " · " + input.evidence);
    }
    return {};
  }
  const [lead] = await sql<{ contact_id: string; deal_id: string | null; state: string; owner_id: string | null; task_id: string | null; listing_id: string | null }[]>
    `select contact_id,deal_id,state,owner_id,task_id,listing_id from crm.inquiries where id = ${input.id}`;
  if (!lead) throw new UserError("Inquiry not found.", 404);
  if (input.action === "lead.update") {
    if (lead.deal_id) throw new UserError("This inquiry already has a deal.");
    await checkAssignee(sql, input.ownerId, lead.owner_id);
    const closing = input.state === "closed";
    const reopening = !closing && lead.state === "closed";
    const taskId = reopening ? await createFollowUp(sql, await contactById(sql, lead.contact_id), input.ownerId) : lead.task_id;
    await sql`update crm.inquiries set state = ${input.state}, owner_id = ${input.ownerId}, resolution_note = ${input.note},
      task_id = ${taskId}, resolved_at = case when ${closing} then coalesce(resolved_at,now()) else null end where id = ${input.id}`;
    if (taskId && closing) {
      await sql`update crm.tasks set done_at = now() where id = ${taskId} and done_at is null`;
    } else if (taskId && input.ownerId !== lead.owner_id) {
      await sql`update crm.tasks set owner_id = ${input.ownerId} where id = ${taskId} and done_at is null`;
    }
    await logActivity(sql, lead.contact_id, member.id, "inquiry", input.state === "closed" ? "Inquiry closed" : "Inquiry updated", input.note);
    return {};
  }
  if (lead.deal_id) return { id: lead.deal_id };
  if (lead.state === "closed") throw new UserError("Reopen this inquiry before converting it.");
  const [stage] = await sql`select id from crm.stages where id = ${input.stageId} and outcome = 'open'`;
  if (!stage) throw new UserError("Choose an open pipeline stage.");
  const result = await crmAction(sql, member, { action: "deal.save", title: input.title, contactId: lead.contact_id,
    stageId: input.stageId, amountCents: input.amountCents, ownerId: lead.owner_id, closeOn: null, notes: "", listingId: lead.listing_id }) as { id: string };
  await sql`update crm.inquiries set state = 'converted', deal_id = ${result.id}, resolved_at = now() where id = ${input.id}`;
  if (lead.task_id) await sql`update crm.tasks set deal_id = ${result.id} where id = ${lead.task_id}`;
  await logActivity(sql, lead.contact_id, member.id, "inquiry", "Inquiry converted to deal", input.title);
  return result;
}
