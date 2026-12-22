import { campaignOutcomes } from "@/lib/campaign-report";
import { id } from "@/lib/domain";
import { requireManager, requireMember } from "@/lib/auth";
import { UserError } from "@/lib/config";
import { serializeCsv } from "@/lib/csv";
import { database, transaction } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import type { CustomField, FieldValues } from "@/lib/fields";

export const dynamic = "force-dynamic";

type Datum = string | number | boolean | Date | null | undefined;
type Row = Record<string, Datum | FieldValues>;

export async function GET(request: Request, route: RouteContext<"/api/export/[entity]">) {
  try {
    requireManager(await requireMember());
    const { entity } = await route.params;
    const sql = database();
    let rows: Row[];
    let headers: string[];
    const customFields = entity === "contacts" || entity === "companies" || entity === "deals"
      ? await sql<CustomField[]>`select * from crm.custom_fields where entity = ${{ contacts:"contact", companies:"company", deals:"deal" }[entity]} order by key`
      : [];
    switch (entity) {
      case "campaign-results": {
        const params = new URL(request.url).searchParams;
        const kind = params.get("kind");
        const campaign = id.safeParse(params.get("id"));
        if ((kind !== "journey" && kind !== "broadcast") || !campaign.success) throw new UserError("Choose a campaign.");
        headers = ["recipient","name","subject","state","accepted_at","delivered_at","replied","unsubscribed","opened_at","clicked_at"];
        rows = await transaction((db) => campaignOutcomes(db,kind,campaign.data));
        break;
      }
      case "contacts":
        headers = ["id","name","email","phone","company","status","owner","source","tags","opted_in","merged_into_id","created_at"];
        rows = await sql<Row[]>`select c.id,c.name,c.email,c.phone,o.name as company,c.status,m.name as owner,c.source,
          array_to_string(c.tags,';') as tags,c.opted_in,c.merged_into_id,c.created_at,c.custom
          from crm.contacts c left join crm.companies o on o.id=c.company_id left join crm.members m on m.id=c.owner_id order by c.created_at,c.id`;
        break;
      case "permission-history":
        headers = ["contact_id","email","opted_in","effective_at","recorded_at","source","evidence_reference","actor_id","actor","message_id"];
        rows = await sql<Row[]>`select h.contact_id,h.email,h.opted_in,h.effective_at,h.recorded_at,h.source,h.evidence_reference,
          h.actor_id,m.name as actor,h.message_id from crm.consent_history h left join crm.members m on m.id=h.actor_id order by h.id`;
        break;
      case "companies":
        headers = ["id","name","website","notes","created_at"];
        rows = await sql<Row[]>`select id,name,website,notes,created_at,custom from crm.companies order by created_at,id`;
        break;
      case "deals":
        headers = ["id","title","contact_id","stage","outcome","amount_usd","owner","expected_close","closed_at","loss_reason","notes","created_at","pipeline","listing"];
        rows = await sql<Row[]>`select d.id,d.title,d.contact_id,s.name as stage,s.outcome,d.amount_cents::float8/100 as amount_usd,
          m.name as owner,d.close_on::text as expected_close,d.closed_at,d.loss_reason,d.notes,d.created_at,s.pipeline,l.address as listing,d.custom
          from crm.deals d join crm.stages s on d.stage_id=s.id left join crm.members m on d.owner_id=m.id
          left join crm.listings l on d.listing_id=l.id order by d.created_at,d.id`;
        break;
      case "leads":
        headers = ["id","contact_id","original_email","source","state","owner","deal_id","message","resolution_note","created_at","resolved_at","listing","open_house","showing_status","preferred_at","confirmed_at","visitor_role","visitor_has_agent"];
        rows = await sql<Row[]>`select i.id,i.contact_id,i.original_email,i.source,i.state,m.name as owner,i.deal_id,
          i.message,i.resolution_note,i.created_at,i.resolved_at,l.address as listing,e.starts_at as open_house,i.showing_status,i.preferred_at,i.confirmed_at,
          i.visitor_role,i.visitor_has_agent
          from crm.inquiries i left join crm.members m on m.id=i.owner_id left join crm.listings l on l.id=i.listing_id
          left join crm.open_houses e on e.id=i.open_house_id order by i.created_at,i.id`;
        break;
      case "tasks":
        headers = ["id","title","kind","contact_id","deal_id","owner","due_on","done_at","created_at"];
        rows = await sql<Row[]>`select t.id,t.title,t.kind,t.contact_id,t.deal_id,m.name as owner,t.due_on::text,t.done_at,t.created_at
          from crm.tasks t left join crm.members m on m.id=t.owner_id order by t.created_at,t.id`;
        break;
      default: throw new UserError("Unknown export.", 404);
    }
    const keys = customFields.map((field) => "custom." + field.key);
    const csv = serializeCsv([...headers,...keys],rows.map((row) => [
      ...headers.map((field) => row[field] as Datum),
      ...customFields.map((field) => (row.custom as FieldValues | undefined)?.[field.key]),
    ]));
    return new Response(csv, { headers: { "Content-Type":"text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="real-estate-crm-' + entity + '.csv"', "Cache-Control":"private, no-store" } });
  } catch (error) { return errorResponse(error); }
}
