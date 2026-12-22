import { requireManager, type Member } from "./auth";
import { UserError } from "./config";
import { checkAssignee, logActivity } from "./crm";
import { database, type Tx } from "./db";
import type { Action, PropertyScope } from "./domain";

export type Listing = { id: string; slug: string; title: string; address: string; owner_id: string | null; published: boolean };
export type OpenHouse = { id: string; slug: string; listing_id: string; starts_at: string; ends_at: string; published: boolean };
export type PropertyContext = { address: string; eventDate?: string };
export type PropertyEvidence = "reported" | "email" | "member" | "manager";
export type PublicProperty = Pick<Listing,"id"|"slug"|"title"|"address"|"owner_id"> & {
  open_house_id: string | null; starts_at: Date | null; ends_at: Date | null;
};

export async function publicProperty(slug: string, now: Date, sql: Tx | ReturnType<typeof database> = database()) {
  const [listing] = await sql<PublicProperty[]>`select id,slug,title,address,owner_id,
    null as open_house_id,null as starts_at,null as ends_at from crm.listings where slug = ${slug} and published
    union all select l.id,o.slug,l.title,l.address,l.owner_id,o.id,o.starts_at,o.ends_at from crm.open_houses o
      join crm.listings l on o.listing_id = l.id where o.slug = ${slug} and o.published and l.published and o.ends_at > ${now}
    limit 1`;
  return listing;
}

export async function propertyContext(sql: Tx, scope: PropertyScope, timezone: string): Promise<PropertyContext> {
  if (scope.kind === "listing") {
    const [listing] = await sql<{ address: string }[]>`select address from crm.listings where id=${scope.id}`;
    if (!listing) throw new UserError("Choose an existing listing.");
    return listing;
  }
  const [event] = await sql<{ address: string; starts_at: Date }[]>`select l.address,o.starts_at from crm.open_houses o
    join crm.listings l on l.id=o.listing_id where o.id=${scope.id}`;
  if (!event) throw new UserError("Choose an existing open house.");
  return { address: event.address, eventDate: new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: timezone }).format(event.starts_at) };
}

type PropertyAction = Extract<Action,{ action: "listing.save"|"openHouse.save"|"showing.save" }>;
export async function propertyAction(sql: Tx, member: Member, input: PropertyAction) {
  if (input.action === "showing.save") {
    const { id, status, when } = input;
    const [inquiry] = await sql<{contact_id: string; showing_status: string | null; confirmed_at: Date | null}[]>
      `select contact_id,showing_status,confirmed_at from crm.inquiries where id=${id} and listing_id is not null`;
    if (!inquiry) throw new UserError("Choose an inquiry linked to a listing.", 404);
    const time = when ? new Date(when) : null;
    const confirmed = status === "requested" ? null : status === "cancelled" ? inquiry.confirmed_at : time ?? inquiry.confirmed_at;
    if (status === "confirmed" && !confirmed) throw new UserError("Enter the confirmed showing time.");
    if (status === "completed" && (!confirmed || !["confirmed","completed"].includes(inquiry.showing_status ?? ""))) {
      throw new UserError("Confirm the showing before marking it complete.");
    }
    await sql`update crm.inquiries set showing_status=${status},confirmed_at=${confirmed},
      preferred_at=case when ${status}='requested' then coalesce(${time},preferred_at) else preferred_at end where id=${id}`;
    await logActivity(sql, inquiry.contact_id, member.id, "showing", "Showing " + status);
    return { id };
  }
  requireManager(member);
  if (input.action === "listing.save") {
    const { id, title, address, ownerId, published } = input;
    const [prior] = id ? await sql<{ owner_id: string | null }[]>`select owner_id from crm.listings where id=${id}` : [];
    await checkAssignee(sql, ownerId, prior?.owner_id);
    const [row] = id
      ? await sql`update crm.listings set title=${title},address=${address},owner_id=${ownerId},published=${published} where id=${id} returning id`
      : await sql`insert into crm.listings (title,address,owner_id,published) values (${title},${address},${ownerId},${published}) returning id`;
    if (!row) throw new UserError("Listing not found.", 404);
    return { id: String(row.id) };
  }
  const { id, listingId, startsAt, endsAt, published } = input;
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (end <= start) throw new UserError("The open house must end after it starts.");
  const [row] = id
    ? await sql`update crm.open_houses set starts_at=${start},ends_at=${end},published=${published} where id=${id} and listing_id=${listingId} returning id`
    : await sql`insert into crm.open_houses (listing_id,starts_at,ends_at,published) values (${listingId},${start},${end},${published}) returning id`;
  if (!row) throw new UserError("Open house not found for this listing.", 404);
  return { id: String(row.id) };
}

export async function matchesProperty(sql: Tx, contactId: string, scope: PropertyScope, emailProof?: {eventId?: string}) {
  const column = scope.kind === "listing" ? sql("listing_id") : sql("open_house_id");
  return (await sql`select 1 from crm.verified_property_inquiries where contact_id=${contactId} and ${column}=${scope.id}
    ${emailProof ? sql`and property_evidence='email'` : sql``}
    ${emailProof?.eventId ? sql`and property_verified_at<=(select happened_at from crm.events where id=${emailProof.eventId})
      and not exists(select 1 from crm.consent_history h where not h.opted_in
        and h.email=(select email from crm.contacts where id=${contactId})
        and h.recorded_at>=(select happened_at from crm.events where id=${emailProof.eventId}))` : sql``} limit 1`).length > 0;
}

export function storedScope(record: { listing_id: string | null; open_house_id: string | null }): PropertyScope | undefined {
  if (record.open_house_id) return {kind:"open-house",id:record.open_house_id};
  if (record.listing_id) return {kind:"listing",id:record.listing_id};
}
