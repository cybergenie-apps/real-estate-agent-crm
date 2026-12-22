import type { Tx } from "./db";
import { localDay, nextWindow, windowEnd, type Settings } from "./schedule";

export const dailyEmailLimit = 100;
const cronInterval = 5 * 60_000;
const estimatedEmailsPerTick = 10;

export const quotaDay = (when: Date) => when.toISOString().slice(0,10);

export function nextQuotaDay(when: Date) {
  const midnight = new Date(quotaDay(when) + "T00:00:00Z");
  return new Date(midnight.getTime() + 86_400_000);
}

async function usage(sql: Tx, when: Date) {
  const day = quotaDay(when);
  const from = new Date(day + "T00:00:00Z");
  const end = nextQuotaDay(when);
  const [counts] = await sql<{used: number; reserved: number}[]>`with observed as (
      select used,observed_at from crm.email_quota where day=${day}
    ), local_attempts as (
      select count(*)::int as total,count(*) filter(where attempted_at>(select observed_at from observed))::int as recent
      from crm.email_slots where day=${day} and attempted_at is not null
    ), inbound as (
      select count(distinct provider_id)::int as total,
        count(distinct provider_id) filter(where happened_at>(select observed_at from observed))::int as recent
      from crm.provider_events where kind='email.received' and happened_at>=${from} and happened_at<${end}
    ) select greatest(a.total+i.total,coalesce((select used from observed),0)+a.recent+i.recent)::int as used,
      (select count(*)::int from crm.email_slots s join crm.outbox o on o.id=s.message_id
        where s.day=${day} and s.attempted_at is null and o.state in ('queued','sending')) as reserved
      from local_attempts a cross join inbound i`;
  return counts;
}

export async function broadcastCapacity(sql: Tx, now: Date, requested: Date, settings: Settings) {
  const first = nextWindow(new Date(Math.max(now.getTime(),requested.getTime())),settings);
  const last = new Date(Math.min(windowEnd(first, settings).getTime(), nextQuotaDay(first).getTime()));
  const counts = await usage(sql, first);
  const day = quotaDay(first);
  const [pending] = await sql<{ total:number }[]>`select count(*)::int as total from crm.outbox o
    left join crm.email_slots s on s.message_id=o.id and s.day=${day}
    where o.state in ('queued','sending') and o.kind<>'broadcast' and o.next_at<${last} and s.message_id is null`;
  const firstTick = Math.ceil(first.getTime()/cronInterval)*cronInterval;
  const timeCapacity = Math.max(0,Math.ceil((last.getTime()-firstTick)/cronInterval))*estimatedEmailsPerTick;
  const available = Math.max(0,Math.min(dailyEmailLimit-counts.used,timeCapacity)-counts.reserved-pending.total);
  return { first,last,day,available,used:counts.used,reserved:counts.reserved,local:localDay(first,settings.timezone) };
}

export async function claimQuota(sql: Tx, messageId: string, now: Date) {
  const day = quotaDay(now);
  const [slot] = await sql<{attempted_at: Date | null}[]>`select attempted_at from crm.email_slots where day=${day} and message_id=${messageId}`;
  if (slot?.attempted_at) return "existing" as const;
  const {used,reserved} = await usage(sql, now);
  if (used >= dailyEmailLimit || (!slot && used+reserved >= dailyEmailLimit)) return null;
  await sql`insert into crm.email_slots (day,message_id,attempted_at) values (${day},${messageId},${now})
    on conflict (day,message_id) do update set attempted_at=excluded.attempted_at`;
  return "claimed" as const;
}

export async function releaseUnusedReservations(sql: Tx) {
  await sql`delete from crm.email_slots s using crm.outbox o where s.message_id=o.id and s.attempted_at is null
    and o.state not in ('queued','sending')`;
  await sql`delete from crm.marketing_slots s using crm.outbox o where s.message_id=o.id and o.first_attempt_at is null
    and o.state not in ('queued','sending')`;
}

export async function observeQuota(sql: Tx, used: number, now: Date) {
  await sql`insert into crm.email_quota (day,used,observed_at) values (${quotaDay(now)},${used},${now})
    on conflict (day) do update set used=excluded.used,observed_at=excluded.observed_at
    where excluded.used>=crm.email_quota.used and excluded.observed_at>=crm.email_quota.observed_at`;
}
