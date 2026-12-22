import type { Listing, OpenHouse, PropertyEvidence } from "./properties";
import type { PipelineKind, PropertyScope, VisitorRole } from "./domain";
import { cache } from "react";
import { demoMode, emailMode } from "./config";
import { database } from "./db";
import type { Contact, Graph, SegmentFilter } from "./domain";
import type { MessageKind, MessageState } from "./outbox";
import type { Settings } from "./schedule";
import type { Member } from "./auth";
import type { Section } from "./navigation";
import type { CustomField, FieldValues } from "./fields";

export type Company = { id: string; name: string; website: string; notes: string; custom: FieldValues };
export type Stage = { id: string; name: string; position: number; pipeline: PipelineKind; outcome: "open"|"won"|"lost"; probability: number };
export type Deal = { id: string; title: string; contact_id: string; stage_id: string; owner_id: string | null;
  amount_cents: number; close_on: string | null; notes: string; updated_at: string; closed_at: string | null; loss_reason: string; listing_id: string | null; custom: FieldValues };
export type Task = { id: string; title: string; contact_id: string | null; deal_id: string | null;
  owner_id: string | null; due_on: string | null; done_at: string | null; kind: "task"|"call"|"meeting"|"email" };
export type Lead = { id: string; contact_id: string; message: string; source: string; original_email: string; owner_id: string | null;
  state: "new" | "working" | "converted" | "closed"; deal_id: string | null; created_at: string; resolution_note: string; resolved_at: string | null;
  listing_id: string | null; open_house_id: string | null; preferred_at: string | null; confirmed_at: string | null;
  showing_status: "requested"|"confirmed"|"completed"|"cancelled"|null; visitor_role: VisitorRole | null; visitor_has_agent: boolean | null;
  property_evidence:PropertyEvidence|null; property_verified:boolean; property_verified_at:string|null; property_verified_by:string|null };
export type ContactContext = { id:string; kind:"inquiry"|"deal"; label:string; at:string };
export type ContactView = Omit<Contact, "created_at"> & { created_at: string; suppressed: boolean };
export type TimelineItem = { id: string; contact_id: string; kind: string; title: string; detail: string; created_at: string };
export type Segment = { id: string; name: string; filter: SegmentFilter };
export type TemplateView = { id: string; name: string; subject: string; html: string };
export type JourneyView = { id: string; name: string; draft: Graph; status: "draft"|"active"|"paused"; revision: number | null; property: PropertyScope | null; active: number; stopped: number; finished: number };
export type Recipient = { id: string; name: string; email: string; reason: string };
export type BroadcastView = { id: string; name: string; segment_id: string; template_id: string;
  status: "draft"|"approved"|"cancelled"; audience: Recipient[] | null; scheduled_at: string | null; send_by: string | null;
  listing_id: string | null; open_house_id: string | null };
export type EmailView = { id: string; contact_id: string | null; kind: MessageKind; recipient: string; subject: string;
  state: MessageState; note: string | null; created_at: string; next_at: string; opened_at: string | null; clicked_at: string | null;
  broadcast_id: string | null; provider_id: string | null; demo_link: string | null; body: string | null };
export type DeliveryReviews = { rows:EmailView[]; matching:number;page:number;pageSize:number };
export type InboundView = { id: string; sender: string; contact_id: string; name: string; body: string; subject: string;
  state: "pending"|"matched"|"automatic"|"review"|"ignored"; note: string | null; received_at: string;
  replied_at: string | null; can_reply: boolean };
export type Workspace = {
  asOf: number;
  settings: Settings; contacts: ContactView[]; companies: Company[]; stages: Stage[]; deals: Deal[]; tasks: Task[];
  members: (Member & { active: boolean })[]; timeline: TimelineItem[]; segments: Segment[]; templates: TemplateView[];
  journeys: JourneyView[]; broadcasts: BroadcastView[]; outbox: EmailView[]; inbound: InboundView[];
  mode: "disabled" | "demo" | "live"; tracking: boolean; reviewCount: number; leads: Lead[]; fields: CustomField[]; listings: Listing[]; openHouses: OpenHouse[]; propertyVisits: { contact_id:string; listing_id:string; open_house_id:string|null }[];
  contactContexts: ContactContext[];
};

export const readWorkspace = cache(async (section: Section, contactId?: string): Promise<Workspace> => {
  const sql = database();
  const demo = demoMode();
  const sales = section === "today" || section === "pipeline" || section === "tasks";
  const campaigns = section === "campaigns";
  const leadsPage = section === "leads";
  const reports = section === "reports";
  const people = section === "contacts";
  const details = people && !!contactId;
  const [settings, contacts, companies, stages, deals, tasks, members, timeline, segments, templates, journeys, broadcasts, outbox, inbound, reviewCount, leads, fields, listings, openHouses, propertyVisits, contactContexts] = await Promise.all([
    sql<Settings[]>`select * from crm.settings`,
    (sales || people || campaigns || leadsPage || section === "companies") ? sql<ContactView[]>`select c.*, s.email is not null as suppressed from crm.contacts c
      left join crm.suppression s on s.email = c.email order by c.created_at desc,c.id` : [],
    (people || section === "companies") ? sql<Company[]>`select * from crm.companies order by name,id` : [],
    (sales || campaigns || leadsPage || reports) ? sql<Stage[]>`select * from crm.stages order by position,name,id` : [],
    (sales || reports || leadsPage) ? sql<Deal[]>`select id,title,contact_id,stage_id,owner_id,amount_cents::float8,close_on::text,notes,updated_at,closed_at,loss_reason,listing_id,custom from crm.deals order by updated_at desc,id` : [],
    (section === "today" || section === "tasks") ? sql<Task[]>`select id,title,contact_id,deal_id,owner_id,due_on::text,done_at,kind from crm.tasks order by done_at nulls first,due_on nulls last,created_at desc,id` : [],
    sql<(Member & { active: boolean })[]>`select * from crm.members order by role,name,id`,
    details ? sql<TimelineItem[]>`select id::text,contact_id,kind,title,detail,created_at from crm.activity where contact_id = ${contactId ?? null} or contact_id in (select id from crm.contacts where merged_into_id=${contactId ?? null}) order by created_at desc,id desc` : [],
    (people || campaigns) ? sql<Segment[]>`select * from crm.segments order by name,id` : [],
    (campaigns) ? sql<TemplateView[]>`select id,name,subject,html from crm.templates order by name,id` : [],
    (campaigns) ? sql<JourneyView[]>`select j.id,j.name,j.draft,j.status,v.revision,v.graph->'property' as property,
       count(*) filter (where e.status = 'active')::int as active,
       count(*) filter (where e.status = 'stopped')::int as stopped,
       count(*) filter (where e.status = 'finished')::int as finished
      from crm.journeys j left join crm.journey_versions v on v.id = j.current_version_id
      left join crm.enrollments e on e.journey_id = j.id group by j.id, v.id order by j.created_at desc,j.id` : [],
    (campaigns) ? sql<BroadcastView[]>`select * from crm.broadcasts order by created_at desc,id` : [],
    (campaigns || details) ? sql<EmailView[]>`select id,contact_id,kind,recipient,state,note,next_at,payload->>'subject' as subject,
        created_at,opened_at,clicked_at,broadcast_id,provider_id,
        case when ${details} and kind in ('direct','reply') then payload->>'text' end as body,
        case when ${demo} and (kind='confirmation' or (kind='receipt' and inquiry_id is not null)) and state='simulated' then
          substring(payload->>'text' from 'https?://[^[:space:]]+/confirm/[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+') end as demo_link
      from crm.outbox ${details ? sql`where contact_id = ${contactId ?? null} or contact_id in (select id from crm.contacts where merged_into_id=${contactId ?? null})` : sql``}
      order by created_at desc,id desc ${campaigns ? sql`limit 500` : sql``}` : [],
    (campaigns || details) ? sql<InboundView[]>`select i.id,i.sender,o.contact_id,c.name,i.body,i.subject,i.state,i.note,i.received_at,i.replied_at,
        i.sender = o.recipient and c.email = o.recipient and c.status <> 'archived' and i.message_id is not null as can_reply
      from crm.inbound i join crm.outbox o on o.id = i.outbound_id join crm.contacts c on c.id = o.contact_id
       ${details ? sql`where c.id = ${contactId ?? null} or c.merged_into_id=${contactId ?? null}` : sql``}
      order by case when i.state = 'review' then 0 else 1 end,i.received_at desc,i.id ${campaigns ? sql`limit 300` : sql``}` : [],
    sql<{ total: number }[]>`select count(*)::int as total from crm.inbound where state = 'review'`,
    leadsPage || reports || section === "today" ? sql<Lead[]>`select id,contact_id,${leadsPage ? sql`message` : sql`'' as message`},
      source,original_email,owner_id,state,deal_id,created_at,resolution_note,resolved_at,listing_id,open_house_id,preferred_at,
      confirmed_at,showing_status,visitor_role,visitor_has_agent,property_evidence,property_verified_at,property_verified_by,
      exists(select 1 from crm.verified_property_inquiries v where v.id=i.id) as property_verified from crm.inquiries i order by created_at desc,id` : [],
    people || campaigns || section === "companies" || section === "pipeline" || section === "today" || section === "settings"
      ? sql<CustomField[]>`select * from crm.custom_fields order by entity,label,key` : [],
    (sales || leadsPage || campaigns || reports || section === "listings") ? sql<Listing[]>`select id,slug,title,address,owner_id,published from crm.listings order by created_at desc,id` : [],
    (campaigns || reports || section === "listings") ? sql<OpenHouse[]>`select id,slug,listing_id,starts_at,ends_at,published from crm.open_houses order by starts_at desc,id` : [],
    campaigns ? sql<Workspace["propertyVisits"]>`select distinct contact_id,listing_id,open_house_id
      from crm.verified_property_inquiries` : [],
    details ? sql<ContactContext[]>`select i.id,'inquiry' as kind,concat_ws(' · ',i.source,l.title) as label,i.created_at as at
      from crm.inquiries i left join crm.listings l on l.id=i.listing_id where i.contact_id=${contactId ?? null} and i.state in ('new','working')
      union all select d.id,'deal',d.title,d.updated_at from crm.deals d join crm.stages s on s.id=d.stage_id
      where d.contact_id=${contactId ?? null} and s.outcome='open' order by at desc,id` : [],

  ]);
  const serializable = { settings: settings[0], contacts, companies, stages, deals, tasks, members, timeline, segments, templates, listings, openHouses, propertyVisits, contactContexts,
    journeys, broadcasts, outbox, inbound, leads, fields, reviewCount: reviewCount[0].total, mode: emailMode(), tracking: process.env.EMAIL_TRACKING_ENABLED === "true",asOf:Date.now() };
  return JSON.parse(JSON.stringify(serializable)) as Workspace;
});
