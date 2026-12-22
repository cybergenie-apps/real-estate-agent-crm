import { createHash } from "node:crypto";
import { z } from "zod";
import { appOrigin, emailMode, UserError } from "./config";
import { contactById, contactChanged, logActivity, saveConsent } from "./crm";
import { lockWorkspace, transaction, type Tx } from "./db";
import { email, id, name, visitorRole, type Contact } from "./domain";
import { confirmationValidityMs, makeToken, plainMail, readToken } from "./content";
import { enqueue } from "./outbox";
import { createInquiry } from "./leads";
import { publicProperty, type PropertyEvidence } from "./properties";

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
      'listingId',listing_id,'openHouseId',open_house_id,'email',original_email,'propertyEvidence','email')
    from crm.inquiries where id=${inquiryId} and contact_id=${contact.id} and original_email=${contact.email}
      and listing_id is not null and submission_id is not null and property_evidence='email'
    on conflict do nothing`;
}

function confirmationLink(purpose: "confirm"|"property", contact: Contact, now: Date, inquiryId?: string, propertyLabel?: string) {
  const token = makeToken({ purpose, contactId:contact.id, email:contact.email, inquiryId,propertyLabel,
    issuedAt:now.getTime(),expiresAt:now.getTime()+confirmationValidityMs });
  return appOrigin() + "/confirm/" + token;
}

async function verifyPropertyEmail(sql: Tx, contact: Contact, inquiryId: string) {
  const [inquiry] = await sql<{property_evidence:PropertyEvidence|null;property_email_verified_at:Date|null}[]>`select property_evidence,property_email_verified_at from crm.inquiries
    where id=${inquiryId} and contact_id=${contact.id} and original_email=${contact.email} and listing_id is not null and submission_id is not null`;
  if (!inquiry) return undefined;
  const firstProof = !inquiry.property_email_verified_at && (inquiry.property_evidence === null || inquiry.property_evidence === "reported" || inquiry.property_evidence === "manager");
  if (firstProof) {
    await sql`update crm.inquiries set property_evidence='email',property_verified_at=stamp.at,
      property_email_verified_at=stamp.at,property_verified_by=null from (select clock_timestamp() as at) stamp where id=${inquiryId}`;
    await logActivity(sql,contact.id,null,"inquiry","Property email confirmed",inquiryId);
  }
  return {firstProof,emailEvidence:firstProof || inquiry.property_evidence === "email"};
}

async function recordEligiblePropertyEntry(sql: Tx, contact: Contact, inquiryId: string, issuedAt: number, proof: {firstProof:boolean;emailEvidence:boolean}|undefined, newConsent = false) {
  if (proof && (proof.firstProof || (newConsent && proof.emailEvidence)) && !(await sql`select 1 from crm.consent_history
      where email=${contact.email} and not opted_in and recorded_at>${new Date(issuedAt)} limit 1`).length) {
    await recordPropertyEntry(sql,contact,inquiryId);
  }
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
    const [visit] = property?.open_house_id ? await sql<{id:string; confirmation_queued:boolean; receipt_queued:boolean; original_email:string; submission_id:string|null;
      property_evidence:PropertyEvidence|null; property_email_verified_at:Date|null}[]>`
      select id,confirmation_queued,receipt_queued,original_email,submission_id,property_evidence,property_email_verified_at
      from crm.inquiries where open_house_id=${property.open_house_id} and contact_id=${primary.id}
      order by created_at,id limit 1` : [];
    const inquiry = visit ?? await createInquiry(sql, primary, { source, message: input.message,
      email: input.email, submissionId: input.submissionId, ownerId, listingId: property?.id,
      openHouseId: property?.open_house_id, preferredAt: input.preferredAt, visitorRole:input.visitorRole, hasAgent:input.hasAgent });
    const mailAllowed = primary.id === contact.id && contact.status !== "archived" && emailMode() !== "disabled"
      && !(await sql`select 1 from crm.suppression where email = ${contact.email}`).length;
    const propertyInquiryId = property && (!visit || (visit.submission_id && visit.original_email === input.email)) ? inquiry.id : undefined;
    const needsProof = !!propertyInquiryId && !visit?.property_email_verified_at && visit?.property_evidence !== "member";
    const [business] = await sql<{name:string;timezone:string}[]>`select name,timezone from crm.settings`;
    const propertyLabel = propertyInquiryId && property ? property.address + (property.starts_at
      ? " · Open house on " + new Intl.DateTimeFormat("en-US",{dateStyle:"long",timeStyle:"short",timeZone:business.timezone}).format(property.starts_at) : "") : undefined;
    let receiptQueued = !!visit?.receipt_queued;
    if (input.receipt && needsProof && receiptQueued && mailAllowed) {
      const [recent] = await sql`select 1 from crm.outbox where kind='receipt' and inquiry_id=${inquiry.id} and recipient=${contact.email}
        and created_at>${new Date(now.getTime()-confirmationValidityMs)} and state not in ('cancelled','failed','suppressed','bounced','complained','missed') limit 1`;
      receiptQueued = !!recent;
    }
    if (input.receipt && !receiptQueued && mailAllowed && await useRate(sql, "receipt-email:" + contact.email,86400,3,now)
      && await useRate(sql,"receipt-workspace",86400,80,now)) {
      let body = "Thank you for reaching out to " + business.name + (property ? " about " + property.address : "") +
        ". We received your " + (property?.open_house_id ? "open-house check-in." : input.preferredAt ? "showing request. Your time is pending confirmation." : "inquiry.");
      if (needsProof) body += "\n\nConfirm your inquiry for " + propertyLabel + " here:\n\n" + confirmationLink("property",contact,now,propertyInquiryId,propertyLabel);
      await enqueue(sql,{kind:"receipt",contactId:contact.id,inquiryId:needsProof ? inquiry.id : undefined,
        mail:plainMail(contact.email,"We received your request",body),now});
      await sql`update crm.inquiries set receipt_queued=true where id=${inquiry.id}`;
      receiptQueued = true;
    }

    let confirmationQueued = !!visit?.confirmation_queued;
    if (input.optIn && !contact.opted_in && mailAllowed
      && await useRate(sql, "confirm-email:" + contact.email, 86400, 1, now)
      && await useRate(sql, "confirm-workspace", 86400, 80, now)) {
      const body = "You asked to receive updates from " + business.name + (propertyLabel ? " and submitted an inquiry for " + propertyLabel : "")
        + ". Confirm " + (propertyLabel ? "both requests" : "that request") + " here:\n\n" + confirmationLink("confirm",contact,now,propertyInquiryId,propertyLabel)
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

export async function updatePreference(value: string, mode: "confirm" | "unsubscribe" | "property") {
  const token = readToken(value, mode);
  if (!token.contactId || !token.email || (mode === "property" && (!token.inquiryId || !token.propertyLabel || !token.expiresAt))) throw new UserError("This link is invalid or expired.");
  await transaction(async (sql) => {
    await lockWorkspace(sql);
    if (token.expiresAt !== undefined && token.expiresAt <= Date.now()) throw new UserError("This link is invalid or expired.");
    let contact = await contactById(sql, token.contactId!);
    let messageId: string | null = null;
    if (mode === "unsubscribe" && token.messageId) {
      const [outbound] = await sql`select id from crm.outbox where id = ${token.messageId} and
        contact_id = ${token.contactId ?? null} and recipient = ${token.email ?? null} and kind in ('journey','broadcast')`;
      messageId = outbound?.id ?? null;
    }
    if (contact.email !== token.email) {
      if (mode !== "unsubscribe") throw new UserError("This link belongs to an older email address.");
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
    if (mode !== "unsubscribe" && (contact.status === "archived" || (await sql`select 1 from crm.suppression where email=${contact.email}`).length)) {
      throw new UserError("This link is invalid or expired.");
    }
    if (mode === "property") {
      const previous = await verifyPropertyEmail(sql,contact,token.inquiryId!);
      if (previous === undefined) throw new UserError("This link is invalid or expired.");
      if (contact.opted_in) await recordEligiblePropertyEntry(sql,contact,token.inquiryId!,token.issuedAt,previous);
      return;
    }
    if (mode === "confirm") {
      const [newer] = await sql`select 1 from crm.consent_history where (contact_id = ${contact.id} or email=${contact.email})
        and recorded_at > ${new Date(token.issuedAt)} limit 1`;
      if (newer && !contact.opted_in) throw new UserError("This confirmation link has expired.");
      const newConsent = !contact.opted_in;
      // Older subscription links remain permission-only, even when they contained an inquiry ID.
      const inquiryId = token.propertyLabel ? token.inquiryId : undefined;
      const previous = inquiryId ? await verifyPropertyEmail(sql,contact,inquiryId) : undefined;
      if (token.propertyLabel && previous === undefined) throw new UserError("This link is invalid or expired.");
      if (newConsent) await saveConsent(sql,contact,true,"Website confirmation",new Date(),null,true);
      if (inquiryId) await recordEligiblePropertyEntry(sql,contact,inquiryId,token.issuedAt,previous,newConsent);
      return;
    }
    if (mode === "unsubscribe" && !contact.opted_in) {
      await sql`update crm.outbox set state=case when first_attempt_at is null then 'cancelled' else 'review' end,
        note='Marketing permission was withdrawn.' where contact_id = ${contact.id} and kind = 'confirmation' and state = 'queued'`;
      const [last] = await sql`select opted_in from crm.consent_history where contact_id = ${contact.id} order by id desc limit 1`;
      if (last && !last.opted_in && !(await sql`select 1 from crm.outbox where contact_id = ${contact.id}
          and kind = 'confirmation' and created_at > (select max(recorded_at) from crm.consent_history where contact_id = ${contact.id}) limit 1`).length) return;
    }
    await saveConsent(sql,contact,false,"Unsubscribe link",new Date(),null,false,messageId);
  });
}
