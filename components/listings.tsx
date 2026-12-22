"use client";

import { House, Plus, QrCode } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Member } from "@/lib/auth";
import type { Listing, OpenHouse } from "@/lib/properties";
import { workspaceInput, workspaceInstant } from "@/lib/schedule";
import type { Workspace } from "@/lib/workspace";
import { Badge, Dialog, EditorForm, Empty, field, PageHeading, readDate, useOperation } from "./ui";

function ListingEditor({ listing, data, close }: {listing?: Listing; data: Workspace; close: () => void}) {
  const run = useOperation();
  return <Dialog title={listing ? "Edit listing" : "New listing"} close={close}>
    <EditorForm close={close} onSave={(form) => run({action:"listing.save",id:listing?.id,title:field(form,"title"),
      address:field(form,"address"),ownerId:field(form,"owner") || null,published:form.has("published")},"Listing saved")}>
      <label>Listing name<input name="title" required maxLength={120} defaultValue={listing?.title}/></label>
      <label>Property address<input name="address" required maxLength={300} defaultValue={listing?.address}/></label>
      <label>Listing agent<select name="owner" defaultValue={listing?.owner_id ?? ""}><option value="">Unassigned</option>
        {data.members.filter((member) => member.active || member.id === listing?.owner_id).map(({id,name}) =>
          <option key={id} value={id}>{name}</option>)}</select></label>
      <label className="check-label"><input type="checkbox" name="published" defaultChecked={listing?.published}/> Publish the public inquiry link</label>
    </EditorForm>
  </Dialog>;
}

function HouseEditor({ listing, event, zone, close }: {listing: Listing; event?: OpenHouse; zone:string; close: () => void}) {
  const run = useOperation();
  return <Dialog title={event ? "Edit open house" : "New open house"} close={close}>
    <EditorForm close={close} onSave={(form) => run({action:"openHouse.save",id:event?.id,listingId:listing.id,
      startsAt:workspaceInstant(field(form,"start"),zone),endsAt:workspaceInstant(field(form,"end"),zone),
      published:form.has("published")},"Open house saved")}>
      <p>{listing.address} · {zone}</p>
      <div className="form-grid">
        <label>Starts<input type="datetime-local" name="start" required defaultValue={workspaceInput(event?.starts_at ?? null,zone)}/></label>
        <label>Ends<input type="datetime-local" name="end" required defaultValue={workspaceInput(event?.ends_at ?? null,zone)}/></label>
      </div>
      <label className="check-label"><input type="checkbox" name="published" defaultChecked={event?.published}/> Publish the public check-in link</label>
    </EditorForm>
  </Dialog>;
}

export function Listings({ data, member, asOf }: {data: Workspace; member: Member; asOf:number}) {
  const [listing, setListing] = useState<Listing | "new" | null>(null);
  const [house, setHouse] = useState<{ listing: Listing; event?: OpenHouse } | null>(null);
  const [clock,setClock] = useState(asOf);
  const now = Math.max(asOf,clock);
  const nextEnd = Math.min(...data.openHouses.map((event) => new Date(event.ends_at).getTime()).filter((end) => end > now));
  useEffect(() => {
    if (!Number.isFinite(nextEnd)) return;
    const timer = window.setTimeout(() => setClock(Date.now()),Math.max(0,Math.min(nextEnd-Date.now(),2_147_483_647)));
    return () => window.clearTimeout(timer);
  },[nextEnd,now]);
  const manager = member.role !== "staff";
  const zone = data.settings.timezone;
  return <>
    <PageHeading title="Listings" description="Share inquiry links and collect open-house sign-ins by property."
      actions={manager && <button className="button primary" onClick={() => setListing("new")}><Plus size={18}/> New listing</button>}/>
    {data.listings.length ? <div className="lead-grid">{data.listings.map((item) =>
      <article className="panel lead-card" key={item.id}>
        <div className="card-heading"><div className="company-title"><span className="tile-icon"><House size={18}/></span>
          <div><h2>{item.title}</h2><small>{item.address}</small></div></div>
          <Badge tone={item.published ? "good" : "muted"}>{item.published ? "Published" : "Draft"}</Badge></div>
        <div className="button-row">
          {item.published && <Link className="button small" href={"/inquiry/" + item.slug} target="_blank">View inquiry link</Link>}
          <Link className="button small" href={"/workspace/leads?listing=" + item.id}>Listing inquiries</Link>
          {manager && <><button className="button small" onClick={() => setListing(item)}>Edit listing</button>
            <button className="button small" onClick={() => setHouse({listing:item})}>New open house</button></>}
        </div>
        {data.openHouses.filter((event) => event.listing_id === item.id).map((event) => {
          const closed = new Date(event.ends_at).getTime() <= now;
          return <div className="property-event" key={event.id}>
          <h3>Open house {closed && <Badge>Closed</Badge>}</h3><p>{readDate(event.starts_at,zone,true)} to {readDate(event.ends_at,zone,true)}</p>
          <div className="button-row">
            {!closed && event.published && item.published && <>
              <Link className="button small" href={"/inquiry/" + event.slug} target="_blank">View check-in</Link>
              <a className="button small" href={"/api/open-houses/" + event.slug + "/qr"} download><QrCode size={16}/> Download QR</a></>}
            <Link className="button small" href={"/workspace/leads?event=" + event.id}>View attendees</Link>
            {manager && <button className="button small" onClick={() => setHouse({listing:item,event})}>Edit open house</button>}
          </div>
        </div>;})}
      </article>)}</div> : <div className="panel"><Empty>Add a listing to share its inquiry link.</Empty></div>}
    {listing && <ListingEditor listing={listing === "new" ? undefined : listing} data={data} close={() => setListing(null)}/>}
    {house && <HouseEditor {...house} zone={zone} close={() => setHouse(null)}/>}
  </>;
}
