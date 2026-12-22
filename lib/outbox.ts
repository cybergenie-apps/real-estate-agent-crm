import { randomBytes, randomUUID } from "node:crypto";
import { emailMode, idempotencyHours, UserError } from "./config";
import { confirmationValidityMs, marketingMail, type Mail } from "./content";
import { conditionMatches } from "./journey-conditions";
import type { Condition, Contact, TemplateContent } from "./domain";
import { lockWorkspace, transaction, type Tx } from "./db";
import { settings, stopEnrollments } from "./crm";
import { localDay, nextWindow, type Settings } from "./schedule";
import { claimQuota, dailyEmailLimit, nextQuotaDay, observeQuota, releaseUnusedReservations } from "./email-capacity";
import type { PropertyContext } from "./properties";

export type MessageState = "queued" | "sending" | "accepted" | "delivered" | "bounced" | "complained"
  | "suppressed" | "failed" | "cancelled" | "review" | "simulated" | "missed";
export type MessageKind = "journey" | "broadcast" | "confirmation" | "receipt" | "reply" | "test" | "direct";
export type Message = {
  id: string; kind: MessageKind; contact_id: string | null; enrollment_id: string | null;
  recipient: string; payload: Mail; alias: string | null; state: MessageState; note: string | null;
  next_at: Date; first_attempt_at: Date | null; accepted_at: Date | null; attempts: number;
  created_at: Date; inquiry_id: string | null;
  claim_id: string | null; provider_id: string | null; message_id: string | null; tracking_at_send: boolean | null;
};
type ClaimedMessage = Message & {quotaClaimedAt:Date|null};
const retryBudget = 5;

type Queued = { kind: MessageKind; mail: Mail; now: Date; due?: Date; contactId?: string | null;
  enrollmentId?: string | null; nodeId?: string; broadcastId?: string; messageId?: string; intentKey?: string;
  inquiryId?: string; dealId?: string; queuedBy?: string };

export async function enqueue(sql: Tx, input: Queued) {
  const domain = emailMode() === "demo" ? "replies.real-estate-crm.example" : process.env.RESEND_INBOUND_DOMAIN?.trim().toLowerCase();
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new UserError("Configure a valid Resend inbound domain.");
  const alias = "r-" + randomBytes(20).toString("hex") + "@" + domain;
  const payload = { ...input.mail, reply_to: alias };
  const [row] = await sql<{ id: string }[]>`insert into crm.outbox
      (id,kind,contact_id,enrollment_id,node_id,broadcast_id,recipient,payload,alias,next_at,created_at,intent_key,inquiry_id,deal_id,queued_by)
    values (${input.messageId ?? randomUUID()},${input.kind},${input.contactId ?? null},${input.enrollmentId ?? null},${input.nodeId ?? null},
      ${input.broadcastId ?? null},${input.mail.to[0]},${sql.json(payload)}::jsonb,${alias},${input.due ?? input.now},${input.now},${input.intentKey ?? null},
      ${input.inquiryId ?? null},${input.dealId ?? null},${input.queuedBy ?? null})
    on conflict do nothing returning id`;
  return row?.id;
}

export async function enqueueMarketing(sql: Tx, input: Omit<Queued,"mail"|"contactId"|"messageId"> & {
  contact: Contact; template: TemplateContent; config: Settings; property?: PropertyContext;
}) {
  const messageId = randomUUID();
  return enqueue(sql,{ ...input, contactId: input.contact.id, messageId,
    mail: marketingMail(input.template,input.contact,input.config,input.now,messageId,input.property) });
}

export async function claimMessage(now: Date) {
  return transaction(async (sql) => {
    await lockWorkspace(sql);
    await sql`update crm.outbox o set
      state=case when o.first_attempt_at is null then 'missed' else 'review' end,
      note=case when o.first_attempt_at is null then 'Approved window ended before dispatch.' else 'Approved window ended. Verify the provider outcome.' end,
      claim_id=null,claim_expires_at=null
      from crm.broadcasts b where o.broadcast_id=b.id and b.send_by<=${now}
        and (o.state='queued' or (o.state='sending' and o.claim_expires_at<=${now}))`;
    await sql`update crm.outbox set
      state=case when first_attempt_at is null then 'cancelled' else 'review' end,
      note=case when first_attempt_at is null then 'Confirmation link expired before dispatch.' else 'Confirmation link expired. Verify the provider outcome.' end,
      claim_id=null,claim_expires_at=null
      where (kind='confirmation' or (kind='receipt' and inquiry_id is not null))
        and created_at<=${new Date(now.getTime()-confirmationValidityMs)}
        and (state='queued' or (state='sending' and claim_expires_at<=${now}))`;
    await releaseUnusedReservations(sql);
    const [pause] = await sql`select 1 from crm.email_worker_state where retry_after>${now}`;
    if (pause) return null;
    const config = await settings(sql);
    const stale = new Date(now.getTime() - idempotencyHours * 3_600_000);
    await sql`update crm.outbox set state = 'review', note = 'Verify the provider outcome before taking action.',
      claim_id = null, claim_expires_at = null where first_attempt_at <= ${stale}
      and (state = 'queued' or (state = 'sending' and claim_expires_at <= ${now}))`;
    const candidates = await sql<(Message & { broadcast_status: string | null; send_by: Date | null; exit_rule: Condition | null; deal_id: string | null })[]>`select o.*, b.status as broadcast_status, b.send_by, e.deal_id, v.graph->'exit' as exit_rule from crm.outbox o
      left join crm.enrollments e on e.id = o.enrollment_id
      left join crm.journeys j on j.id = e.journey_id
      left join crm.journey_versions v on v.id=e.version_id
      left join crm.broadcasts b on b.id = o.broadcast_id
      where o.next_at <= ${now}
        and (o.state = 'queued' or (o.state = 'sending' and o.claim_expires_at <= ${now}))
        and (o.kind <> 'journey' or e.status <> 'active' or (
          j.status = 'active' and e.paused_at is null and not exists (
            select 1 from crm.inbound i join crm.outbox linked on linked.id = i.outbound_id
            where linked.enrollment_id = o.enrollment_id and i.state in ('pending','review')
          )
        ))
      order by case when o.kind in ('confirmation','receipt','test','reply','direct') then 0 else 1 end, o.next_at, o.created_at, o.id
      limit 60`;
    for (const message of candidates) {
      const previousAttempt = message.first_attempt_at?.getTime();
      const review = previousAttempt !== undefined && (
        now.getTime() - previousAttempt >= idempotencyHours * 3_600_000 || message.attempts >= retryBudget
      );
      if (review) {
        await sql`update crm.outbox set state = 'review', note = 'Verify the provider outcome before taking action.',
          claim_id = null, claim_expires_at = null where id = ${message.id}`;
        continue;
      }
      const isMarketing = message.kind === "journey" || message.kind === "broadcast";
      const [suppression] = await sql`select reason from crm.suppression where email = ${message.recipient}`;
      const [contact] = message.contact_id ? await sql<Contact[]>`select * from crm.contacts where id = ${message.contact_id}` : [];
      const [enrollment] = message.kind === "journey" ? await sql`select status from crm.enrollments where id = ${message.enrollment_id}` : [];
      if (message.enrollment_id && contact && message.exit_rule && await conditionMatches(sql,contact,message.exit_rule,message.deal_id)) {
        await stopEnrollments(sql,{enrollmentId:message.enrollment_id},"Exit goal matched.");
        if (message.state === "sending") {
          await sql`update crm.outbox set state='review',note='Verify the previous attempt after an exit goal.',claim_id=null,claim_expires_at=null where id=${message.id}`;
        }
        continue;
      }
      const invalidContact = message.kind !== "test" && (!contact || contact.email !== message.recipient || contact.status === "archived");
      const withdrawn = isMarketing && (!contact?.opted_in || (enrollment && enrollment.status !== "active") || message.broadcast_status === "cancelled");
      const confirmationObsolete = message.kind === "confirmation" && contact?.opted_in;
      if (suppression || invalidContact || withdrawn || confirmationObsolete) {
        const state = previousAttempt !== undefined ? "review" : suppression ? "suppressed" : "cancelled";
        await sql`update crm.outbox set state = ${state}, note = ${suppression?.reason ?? "Recipient or permission changed."},
          claim_id = null, claim_expires_at = null where id = ${message.id}`;
        continue;
      }
      const eligibleAt = isMarketing ? nextWindow(now, config) : now;
      const day = localDay(now, config.timezone);
      const [marketingSlot] = isMarketing ? await sql<{message_id: string}[]>`select message_id from crm.marketing_slots
        where day=${day} and recipient=${message.recipient}` : [];
      const deferred = eligibleAt > now ? eligibleAt : marketingSlot && marketingSlot.message_id !== message.id
        ? nextWindow(now,config,true) : null;
      const quota = deferred ? null : await claimQuota(sql,message.id,now);
      const quotaDeferred = !deferred && !quota;
      if (deferred || quotaDeferred) {
        const next = deferred ?? nextQuotaDay(now);
        if (message.send_by && next >= message.send_by) {
          await sql`update crm.outbox set state=${previousAttempt === undefined ? "missed" : "review"},
            note='Capacity or sending hours closed this approved window.',claim_id=null,claim_expires_at=null where id=${message.id}`;
          await releaseUnusedReservations(sql);
        } else {
          await sql`update crm.outbox set state='queued',next_at=${next},claim_id=null,claim_expires_at=null where id=${message.id}`;
        }
        continue;
      }
      if (isMarketing && !marketingSlot) {
        await sql`insert into crm.marketing_slots (day,recipient,message_id) values (${day},${message.recipient},${message.id})`;
      }
      const [claimed] = await sql<Message[]>`update crm.outbox
        set state = 'sending', claim_id = ${randomUUID()}, claim_expires_at = ${new Date(now.getTime() + 120_000)},
          attempts = attempts + 1, first_attempt_at = coalesce(first_attempt_at,${now}),
          tracking_at_send = case when attempts=0 then ${emailMode()==="live" && process.env.EMAIL_TRACKING_ENABLED==="true" && isMarketing}
            else tracking_at_send end
        where id = ${message.id} returning *`;
      return {...claimed,quotaClaimedAt:quota==="claimed" ? now : null};
    }
    return null;
  });
}

export type Delivery = (
  | { state: "accepted" | "simulated"; providerId: string; messageId?: string }
  | { state: "expired"; note: string }
  | { state: "retry" | "failed" | "review"; note: string; waitMs?: number; definite?: boolean }) & { quotaUsed?: number; holdUntil?: Date };

export async function finishMessage(message: ClaimedMessage, result: Delivery, now: Date) {
  await transaction(async (sql) => {
    await lockWorkspace(sql);
    if (result.quotaUsed !== undefined) await observeQuota(sql,result.quotaUsed,now);
    if (result.holdUntil) await sql`insert into crm.email_worker_state (retry_after) values (${result.holdUntil})
      on conflict (singleton) do update set retry_after=greatest(crm.email_worker_state.retry_after,excluded.retry_after)`;
    if (result.state === "accepted" || result.state === "simulated") {
      await sql`update crm.outbox set state = case when state = 'sending' then ${result.state} else state end,
          provider_id = coalesce(provider_id,${result.providerId}), message_id = coalesce(message_id,${result.messageId ?? null}),
          accepted_at = coalesce(accepted_at,${now}), claim_id = null, claim_expires_at = null, note = null
        where id = ${message.id} and claim_id = ${message.claim_id}`;
      return;
    }
    if (result.state === "expired") {
      const firstClaim = message.attempts === 1;
      const [closed] = await sql`update crm.outbox set
        state=${firstClaim ? "cancelled" : "review"},note=${firstClaim ? result.note : "Confirmation link expired. Verify the provider outcome."},
        attempts=attempts-1,first_attempt_at=case when ${firstClaim} then null else first_attempt_at end,
        tracking_at_send=case when ${firstClaim} then null else tracking_at_send end,claim_id=null,claim_expires_at=null
        where id=${message.id} and claim_id=${message.claim_id} and state='sending' returning id`;
      if (closed && message.quotaClaimedAt) await sql`delete from crm.email_slots where message_id=${message.id} and attempted_at=${message.quotaClaimedAt}`;
      return;
    }
    if (!("note" in result)) return;
    if (result.definite && message.attempts === 1 && message.kind !== "broadcast") {
      await sql`delete from crm.marketing_slots where message_id = ${message.id}
        and exists (select 1 from crm.outbox where id = ${message.id} and state = 'sending' and claim_id = ${message.claim_id})`;
    }
    const retry = result.state === "retry" && message.attempts < retryBudget;
    const delay = Math.max(5 * 60_000 * (2 ** (message.attempts - 1)), result.waitMs ?? 0);
    const next = new Date(Math.max(now.getTime() + delay,result.holdUntil?.getTime() ?? 0));
    const state = retry ? "queued" : result.state === "retry" ? "review" : result.state;
    await sql`update crm.outbox set state = ${state}, note = ${result.note}, next_at = ${next}, claim_id = null, claim_expires_at = null
      where id = ${message.id} and claim_id = ${message.claim_id} and state = 'sending'`;
  });
}

export function expiredLinkDelivery(message: Message,now: Date): Delivery|undefined {
  if ((message.kind === "confirmation" || (message.kind === "receipt" && message.inquiry_id))
    && message.created_at.getTime()+confirmationValidityMs<=now.getTime()) {
    return {state:"expired",note:"Confirmation link expired before dispatch."};
  }
}

export async function deliver(message: Message,now?: Date): Promise<Delivery> {
  const mode = emailMode();
  const expired = expiredLinkDelivery(message,now ?? new Date());
  if (expired) return expired;
  if (mode === "demo") return { state: "simulated", providerId: "demo-" + message.id, messageId: "<" + message.id + "@real-estate-crm.example>" };
  if (mode !== "live") return { state: "review", note: "Email delivery is disabled." };
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json",
        "Idempotency-Key": "real-estate-crm/" + message.id },
      body: JSON.stringify({ ...message.payload, tags: [{ name: "crm_id", value: message.id }] }),
      signal: AbortSignal.timeout(6500),
    });
    const quotaHeader = response.headers.get("x-resend-daily-quota");
    const quotaUsed = quotaHeader && /^\d+$/.test(quotaHeader) ? Number(quotaHeader) : undefined;
    if (response.ok) {
      const body = await response.json() as { id?: string };
      if (body.id) return { state: "accepted", providerId: body.id, quotaUsed };
      return { state: "retry", note: "Acceptance could not be confirmed.", quotaUsed };
    }
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After") ?? "";
      const seconds = Number(retryAfter);
      const waitMs = Number.isFinite(seconds) ? seconds * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
      const error = await response.json().catch(() => ({})) as { name?: string };
      const now = new Date();
      if (error.name === "daily_quota_exceeded") {
        return { state:"retry",note:"Resend’s daily quota was reached.",quotaUsed:dailyEmailLimit,
          holdUntil:nextQuotaDay(now),definite:true };
      }
      if (error.name === "monthly_quota_exceeded") {
        return { state:"retry",note:"Resend’s monthly quota was reached.",quotaUsed,
          holdUntil:new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,1)),definite:true };
      }
      return { state:"retry",note:"Resend asked the worker to retry later.",quotaUsed,waitMs,
        holdUntil:new Date(now.getTime()+Math.max(waitMs,1000)),definite:true };
    }
    if (response.status === 409) return { state: "review", note: "Resend reported an idempotency conflict. Verify the existing send." };
    if (response.status >= 500 || response.status === 408) return { state: "retry", note: "Resend did not confirm acceptance." };
    return message.attempts > 1
      ? { state: "review", note: "A retry was rejected after an earlier unconfirmed attempt." }
      : { state: "failed", note: "Resend rejected the request (HTTP " + response.status + "). Check sender and account setup.", definite: true };
  } catch {
    return { state: "retry", note: "The network response was inconclusive." };
  }
}
