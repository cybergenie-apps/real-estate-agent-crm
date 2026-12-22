import { createHash } from "node:crypto";
import { z } from "zod";
import { appOrigin, emailMode, UserError } from "./config";
import { contactById, contactChanged, saveConsent } from "./crm";
import { lockWorkspace, transaction, type Tx } from "./db";
import { email, id, name, visitorRole, type Contact } from "./domain";
import { makeToken, plainMail, readToken } from "./content";
import { enqueue } from "./outbox";
import { createInquiry } from "./leads";
import { publicProperty } from "./properties";

export const intakeInput = z.object({
  submissionId: id, name, email, phone: z.string().trim().max(60).default(""),
  message: z.string().trim().min(1).max(3000), optIn: z.boolean(), propertySlug: id.optional(), preferredAt: z.iso.datetime({offset:true}).nullish(),
  receipt: z.boolean().optional(), website: z.string().max(300).optional(),
  visitorRole:visitorRole.nullish(), hasAgent:z.boolean().nullish(),
});

async function useRate(sql: Tx, bucket: string, spanSeconds: number, max: number, now: Date) {
  const start = new Date(Math.floor(now.getTime() / (spanSeconds * 1000)) * spanSeconds * 1000);
  const key = createHash("sha256").update(bucket).digest("hex");
  const [row] = await sql<{ hits: number }[]>`insert into crm.intake_rate (bucket, window_start, hits) values (${key}, ${start}, 1)
     on conflict (bucket, window_start) do update set hits = crm.intake_rate.hits + 1 returning hits`;
  return row.hits <= max;
}

async function recordPropertyEntry(sql: Tx, contact: Contact, inquiryId: string) {
  await sql`insert into crm.events (contact_id,kind,detail)
    select contact_id,'property.received',jsonb_build_object('inquiryId',id,'inquiredAt',created_at,
      'listingId',listing_id,'openHouseId',open_house_id,'email',original_email)
    from crm.inquiries where id=${inquiryId} and contact_id=${contact.id} and original_email=${contact.email}
      and listing_id is not null and submission_id is not null
    on conflict do nothing`;
}

export async function submitInquiry(input: z.infer<typeof intakeInput>, address: string | null, now = new Date()) {
  if (input.website) return { ok: true, confirmationQueued: false, receiptQueued: false };
  const result = await transaction(async (sql) => {
    await lockWorkspace(sql);
    const [prior] = await sql`select confirmation_queued,receipt_queued from crm.inquiries where submission_id = ${input.submissionId}`;
    if (prior) return { ok: true, confirmationQueued: !!prior.confirmation_queued, receiptQueued: !!prior.receipt_queued };
    const property = input.propertySlug ? await publicProperty(input.propertySlug, now, sql) : undefined;
    if (input.propertySlug && !property) throw new UserError("This intake link is closed.", 404);
    if (input.preferredAt && (!property || property.open_house_id || new Date(input.preferredAt) <= now)) {
      throw new UserError("Choose a future time for a showing at a listed property.");
    }
    if (!property?.open_house_id && (input.visitorRole || input.hasAgent != null)) {
      throw new UserError("Visitor details are only available at an open house.");
    }
    const visitorBucket = property?.open_house_id ? "open-house:" + property.open_house_id : "intake-visitor";
    const visitorAllowed = address ? await useRate(sql, visitorBucket + ":" + address, 600, property?.open_house_id ? 40 : 10, now) : true;
    if (!visitorAllowed || !await useRate(sql, "intake-workspace", 600, 80, now)) return null;

    const source = property?.open_house_id ? "Open house" : input.preferredAt ? "Showing request" : property ? "Listing inquiry" : "Website inquiry";
    let [contact] = await sql<Contact[]>`select * from crm.contacts where email = ${input.email}`;
    if (!contact) {
      [contact] = await sql<Contact[]>`insert into crm.contacts (name,email,phone,source,owner_id)
        values (${input.name},${input.email},${input.phone},${source},
          (select id from crm.members where id=${property?.owner_id ?? null} and active)) returning *`;
      await contactChanged(sql, null, contact);
    }
    const primary = contact.merged_into_id ? await contactById(sql,contact.merged_into_id) : contact;
    const candidates = [primary.owner_id,property?.owner_id].filter((person): person is string => !!person);
    const active = candidates.length ? await sql<{id:string}[]>`select id from crm.members where active and id in ${sql(candidates)}` : [];
    const ownerId = candidates.find((person) => active.some((member) => member.id === person)) ?? null;
    const [visit] = property?.open_house_id ? await sql<{id:string; confirmation_queued:boolean; receipt_queued:boolean}[]>`
      select id,confirmation_queued,receipt_queued from crm.inquiries where open_house_id=${property.open_house_id} and contact_id=${primary.id}
      order by created_at,id limit 1` : [];
    const inquiry = visit ?? await createInquiry(sql, primary, { source, message: input.message,
      email: input.email, submissionId: input.submissionId, ownerId, listingId: property?.id,
      openHouseId: property?.open_house_id, preferredAt: input.preferredAt, visitorRole:input.visitorRole, hasAgent:input.hasAgent });
    const mailAllowed = primary.id === contact.id && contact.status !== "archived" && emailMode() !== "disabled"
      && !(await sql`select 1 from crm.suppression where email = ${contact.email}`).length;
    if (property && !visit && contact.opted_in && mailAllowed) await recordPropertyEntry(sql,contact,inquiry.id);
    let receiptQueued = !!visit?.receipt_queued;
    if (input.receipt && !receiptQueued && mailAllowed && await useRate(sql, "receipt-email:" + contact.email,86400,3,now)
      && await useRate(sql,"receipt-workspace",86400,80,now)) {
      const [business] = await sql`select name from crm.settings`;
      const body = "Thank you for reaching out to " + business.name + (property ? " about " + property.address : "") +
        ". We received your " + (property?.open_house_id ? "open-house check-in." : input.preferredAt ? "showing request. Your time is pending confirmation." : "inquiry.");
      await enqueue(sql,{kind:"receipt",contactId:contact.id,mail:plainMail(contact.email,"We received your request",body),now});
      await sql`update crm.inquiries set receipt_queued=true where id=${inquiry.id}`;
      receiptQueued = true;
    }

    let confirmationQueued = !!visit?.confirmation_queued;
    if (input.optIn && !contact.opted_in && mailAllowed
      && await useRate(sql, "confirm-email:" + contact.email, 86400, 1, now)
      && await useRate(sql, "confirm-workspace", 86400, 80, now)) {
      const token = makeToken({ purpose: "confirm", contactId: contact.id, email: contact.email, issuedAt: now.getTime(),
        inquiryId:property ? inquiry.id : undefined,
        expiresAt: now.getTime() + 48 * 3600 * 1000 });
      const [business] = await sql`select name from crm.settings`;
      const body = "You asked to receive updates from " + business.name + ". Confirm that request here:\n\n" + appOrigin() + "/confirm/" + token
        + "\n\nIf you did not ask for updates, you can ignore this email.";
      await enqueue(sql, { kind: "confirmation", contactId: contact.id, mail: plainMail(contact.email, "Confirm your email preferences", body), now });
      await sql`update crm.inquiries set confirmation_queued = true where id = ${inquiry.id}`;
      confirmationQueued = true;
    }
    return { ok: true, confirmationQueued, receiptQueued };
  });
  if (!result) throw new UserError("This form has received multiple requests. Please wait and try again.", 429);
  return result;
}

export async function updatePreference(value: string, mode: "confirm" | "unsubscribe") {
  const token = readToken(value, mode);
  if (!token.contactId || !token.email) throw new UserError("This link is invalid or expired.");
  await transaction(async (sql) => {
    await lockWorkspace(sql);
    let contact = await contactById(sql, token.contactId!);
    let messageId: string | null = null;
    if (mode === "unsubscribe" && token.messageId) {
      const [outbound] = await sql`select id from crm.outbox where id = ${token.messageId} and
        contact_id = ${token.contactId ?? null} and recipient = ${token.email ?? null} and kind in ('journey','broadcast')`;
      messageId = outbound?.id ?? null;
    }
    if (contact.email !== token.email) {
      if (mode === "confirm") throw new UserError("This link belongs to an older email address.");
      const [sameAddress] = await sql<Contact[]>`select * from crm.contacts where email = ${token.email ?? null}`;
      if (sameAddress) contact = sameAddress;
      else {
        if (messageId && !(await sql`select 1 from crm.consent_history where message_id = ${messageId} limit 1`).length) {
          await sql`insert into crm.consent_history (contact_id, email, opted_in, source, effective_at, message_id)
            values (${contact.id}, ${token.email ?? ""}, false, 'Unsubscribe from prior address', now(), ${messageId})`;
        }
        return;
      }
    }
    if (mode === "confirm") {
      const [newer] = await sql`select 1 from crm.consent_history where contact_id = ${contact.id} and recorded_at > ${new Date(token.issuedAt)} limit 1`;
      if (newer && !contact.opted_in) throw new UserError("This confirmation link has expired.");
    }
    if (mode === "unsubscribe" && !contact.opted_in) {
      await sql`update crm.outbox set state = 'cancelled' where contact_id = ${contact.id} and kind = 'confirmation' and state = 'queued'`;
      const [last] = await sql`select opted_in from crm.consent_history where contact_id = ${contact.id} order by id desc limit 1`;
      if (last && !last.opted_in && !(await sql`select 1 from crm.outbox where contact_id = ${contact.id}
          and kind = 'confirmation' and created_at > (select max(recorded_at) from crm.consent_history where contact_id = ${contact.id}) limit 1`).length) return;
    }
    if (mode === "confirm" && contact.opted_in) return;
    await saveConsent(sql, contact, mode === "confirm", mode === "confirm" ? "Website confirmation" : "Unsubscribe link", new Date(), null, mode === "confirm", messageId);
    if (mode === "confirm" && token.inquiryId) await recordPropertyEntry(sql,contact,token.inquiryId);
  });
}
