import type { Tx } from "./db";
import type { MessageState } from "./outbox";
import type { DeliveryReviews, EmailView } from "./workspace";

type CampaignKind = "journey" | "broadcast";
export type Outcome = { id: string; name: string | null; recipient: string; subject: string; state: MessageState;
  created_at: string; accepted_at: string | null; delivered_at: string | null; opened_at: string | null; clicked_at: string | null;
  tracking_at_send: boolean | null; replied: boolean; unsubscribed: boolean };
type Totals = {
  total: number; accepted: number; delivered: number; failed: number; queued: number; simulated: number;
  bounced: number; complained: number; suppressed: number; review: number; cancelled: number; missed: number;
  tracked: number; opens: number; clicks: number; replies: number; unsubscribes: number;
};
export type CampaignReport = Totals & { rows: Outcome[]; matching: number; page: number; pageSize: number };
const pageSize = 25;

export async function deliveryReviews(sql:Tx, search="", page=1): Promise<DeliveryReviews> {
  const scope = sql`state='review' and strpos(lower(recipient || ' ' || kind || ' ' || coalesce(payload->>'subject','')),${search.toLowerCase()})>0`;
  const [{matching}] = await sql<{matching:number}[]>`select count(*)::int as matching from crm.outbox where ${scope}`;
  const current = Math.min(page,Math.max(1,Math.ceil(matching/pageSize)));
  const rows = await sql<EmailView[]>`select id,contact_id,kind,recipient,state,note,next_at,payload->>'subject' as subject,
    created_at,opened_at,clicked_at,broadcast_id,provider_id,null as body,null as demo_link
    from crm.outbox where ${scope} order by created_at desc,id desc limit ${pageSize} offset ${(current-1)*pageSize}`;
  return {matching,page:current,pageSize,rows};
}

function campaignScope(sql: Tx, kind: CampaignKind, id: string) {
  return kind === "broadcast" ? sql`o.broadcast_id=${id} and o.kind='broadcast'`
    : sql`o.kind='journey' and exists (select 1 from crm.enrollments e where e.id=o.enrollment_id and e.journey_id=${id})`;
}
function replied(sql: Tx) {
  return sql`exists (select 1 from crm.inbound i where i.outbound_id=o.id and i.state='matched')`;
}
function unsubscribed(sql: Tx) {
  return sql`exists (select 1 from crm.consent_history c where c.message_id=o.id and not c.opted_in)`;
}
function matches(sql: Tx, search: string) {
  return sql`strpos(lower(o.recipient || ' ' || coalesce(c.name,'') || ' ' || coalesce(o.payload->>'subject','')),${search.toLowerCase()})>0`;
}
export function campaignOutcomes(sql: Tx, kind: CampaignKind, id: string, search = "", page?: number) {
  return sql<Outcome[]>`select o.id,c.name,o.recipient,o.payload->>'subject' as subject,o.state,o.created_at,
    case when o.state<>'simulated' then o.accepted_at end as accepted_at,o.delivered_at,o.opened_at,o.clicked_at,o.tracking_at_send,
    ${replied(sql)} as replied,${unsubscribed(sql)} as unsubscribed from crm.outbox o left join crm.contacts c on c.id=o.contact_id
    where ${campaignScope(sql,kind,id)} and ${matches(sql,search)} order by o.created_at desc,o.id desc
    ${page === undefined ? sql`` : sql`limit ${pageSize} offset ${(page-1)*pageSize}`}`;
}

export async function campaignReport(sql: Tx, kind: CampaignKind, id: string, search = "", page = 1): Promise<CampaignReport> {
  const [counts] = await sql<(Totals & { matching: number })[]>`select count(*)::int as total,
    count(*) filter (where ${matches(sql,search)})::int as matching,
    count(*) filter (where o.accepted_at is not null and o.state <> 'simulated')::int as accepted,
    count(*) filter (where o.delivered_at is not null)::int as delivered,
    count(*) filter (where o.state='failed')::int as failed,
    count(*) filter (where o.state in ('queued','sending'))::int as queued,
    count(*) filter (where o.state='simulated')::int as simulated,
    count(*) filter (where o.state='bounced')::int as bounced,
    count(*) filter (where o.state='complained')::int as complained,
    count(*) filter (where o.state='suppressed')::int as suppressed,
    count(*) filter (where o.state='review')::int as review,
    count(*) filter (where o.state='cancelled')::int as cancelled,
    count(*) filter (where o.state='missed')::int as missed,
    count(*) filter (where o.delivered_at is not null and o.tracking_at_send is true)::int as tracked,
    count(*) filter (where o.opened_at is not null)::int as opens,
    count(*) filter (where o.clicked_at is not null)::int as clicks,
    count(*) filter (where ${replied(sql)})::int as replies,
    count(*) filter (where ${unsubscribed(sql)})::int as unsubscribes
    from crm.outbox o left join crm.contacts c on c.id=o.contact_id where ${campaignScope(sql,kind,id)}`;
  const current = Math.min(page,Math.max(1,Math.ceil(counts.matching/pageSize)));
  return { ...counts,rows:await campaignOutcomes(sql,kind,id,search,current),page:current,pageSize };
}
