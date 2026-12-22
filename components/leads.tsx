"use client";

import { ArrowRight, Inbox, Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { Member } from "@/lib/auth";
import { workspaceInput,workspaceInstant } from "@/lib/schedule";
import { inReportPeriod } from "@/lib/sales-report";
import type { Lead, Workspace } from "@/lib/workspace";
import { ExportLink, Badge, Dialog, EditorForm, Empty, field, initials, PageHeading, readDate, SearchBox, useOperation } from "./ui";

const propertyEvidenceLabels: Record<NonNullable<Lead["property_evidence"]>,string> = {
  reported:"Reported association",email:"Email confirmed",member:"Member recorded",manager:"Manager verified",
};

function OwnerPicker({ data, owner }: { data: Workspace; owner: string | null }) {
  return <label>Assigned to<select name="owner" defaultValue={owner ?? ""}><option value="">Unassigned</option>
    {data.members.filter((person) => person.active || person.id === owner)
      .map((person) => <option value={person.id} key={person.id}>{person.name}</option>)}</select></label>;
}

export function Leads({ data, member, query }: { data: Workspace; member: Member;
  query?: { leadId?: string; listingId?: string; eventId?: string; showings?: boolean; cohort?:{from:string;to:string;owner:string} } }) {
  const run = useOperation();
  const [filter,setFilter] = useState(query?.showings ? "Showings" : query?.leadId || query?.listingId || query?.eventId ? "All" : "Open");
  const [owner,setOwner] = useState(query?.cohort?.owner ?? "");
  const [search,setSearch] = useState("");
  const [modal,setModal] = useState<"new"|"edit"|"convert"|"showing"|"verify"|null>(null);
  const [selected,setSelected] = useState("");
  const lead = data.leads.find((item) => item.id === selected);
  const person = lead && data.contacts.find((contact) => contact.id === lead.contact_id);
  const rows = data.leads.filter((item) => (filter === "All" || (filter === "Open" && ["new","working"].includes(item.state)) || (filter === "Showings" && item.showing_status) || filter.toLowerCase() === item.state)
    && (!query?.leadId || item.id === query.leadId)
    && (!query?.listingId || item.listing_id === query.listingId)
    && (!query?.eventId || item.open_house_id === query.eventId)
    && (!query?.cohort || inReportPeriod(item.created_at,{...query.cohort,zone:data.settings.timezone}))
    && (!owner || (item.owner_id ?? "unassigned") === owner)).filter((item) => {
      const current = data.contacts.find((contact) => contact.id === item.contact_id);
      return [current?.name,item.original_email,item.source,item.message].join(" ").toLowerCase().includes(search.toLowerCase());
    });
  function edit(item: Lead, mode: "edit"|"convert"|"showing"|"verify") { setSelected(item.id); setModal(mode); }
  return <>
    <PageHeading title="Leads" description="Review incoming inquiries, assign follow-up, and convert qualified leads into deals."
      actions={<>{member.role !== "staff" && <ExportLink entity="leads"/>}
        <button className="button primary" onClick={() => setModal("new")}><Plus size={18}/> New inquiry</button></>}/>
    <div className="table-tools">
      <SearchBox value={search} onChange={setSearch} label="Search inquiries"/>
      <label className="compact-select"><span className="sr-only">Inquiry status</span><select value={filter} onChange={(event) => setFilter(event.target.value)}>
        {["Open","New","Working","Showings","Converted","Closed","All"].map((item) => <option key={item}>{item}</option>)}</select></label>
      <label className="compact-select"><span className="sr-only">Inquiry owner</span><select value={owner} onChange={(event) => setOwner(event.target.value)}>
        <option value="">All owners</option><option value="unassigned">Unassigned</option>
        {data.members.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      {(query?.leadId || query?.listingId || query?.eventId) && <Link className="text-button" href="/workspace/leads">Clear inquiry filter</Link>}
    </div>
    {query?.cohort && <p className="notice report-notice">Inquiry dates: {query.cohort.from} through {query.cohort.to} · {data.settings.timezone} · {rows.length} inquiries</p>}
    {!rows.length ? <div className="panel"><Empty>No inquiries in this view.</Empty></div> : <div className="lead-grid">{rows.map((item) => {
      const contact = data.contacts.find((person) => person.id === item.contact_id);
      return <article key={item.id} className="panel lead-card">
        <div className="card-heading"><div className="company-title"><span className="avatar light">{initials(contact?.name ?? "Inquiry")}</span>
          <div><h2>{contact?.name ?? "Inquiry"}</h2><small>{item.original_email || contact?.email || contact?.phone}</small></div></div>
          <Badge tone={item.state === "converted" ? "good" : item.state === "new" ? "violet" : "muted"}>{item.state}</Badge></div>
        <p className="lead-message">{item.message}</p>
        {item.listing_id && <p>{data.listings.find((property) => property.id === item.listing_id)?.address}
          {item.open_house_id && " · Open-house check-in"}</p>}
        {(item.listing_id || item.visitor_role || item.visitor_has_agent !== null) && <div className="tags">
          {item.listing_id && <Badge tone={item.property_verified ? "good" : "muted"}>{item.property_evidence === "email" && !item.property_verified
            ? "Email changed · review needed" : item.property_evidence ? propertyEvidenceLabels[item.property_evidence] : "Verification unknown"}</Badge>}
          {item.visitor_role && <Badge><span className="capital">{item.visitor_role}</span></Badge>}
          {item.visitor_has_agent !== null && <Badge>{item.visitor_has_agent ? "Working with an agent" : "No agent reported"}</Badge>}
        </div>}
        {item.showing_status && <p><strong>Showing {item.showing_status}</strong> · {readDate(item.confirmed_at ?? item.preferred_at,data.settings.timezone,true)}</p>}
        <div className="lead-meta"><span><Inbox size={14}/> {item.source}</span><span>{readDate(item.created_at,data.settings.timezone,true)}</span>
          <span>{data.members.find((person) => person.id === item.owner_id)?.name ?? "Unassigned"}</span></div>
        {item.resolution_note && <p className="muted-copy">{item.resolution_note}</p>}
        <div className="button-row">
          {item.deal_id ? <Link className="button small" href={"/workspace/pipeline?deal=" + item.deal_id}>Open deal <ArrowRight size={15}/></Link> : <>
            <button className="button small" onClick={() => edit(item,"edit")}>{item.state === "closed" ? "Reopen or edit" : "Assign or update"}</button>
            {item.state !== "closed" && <button className="button small primary" onClick={() => edit(item,"convert")}>Convert to deal</button>}</>}
          {item.listing_id && <button className="button small" onClick={() => edit(item,"showing")}>Manage showing</button>}
          {item.listing_id && !item.property_verified && member.role !== "staff" && <button className="button small" onClick={() => edit(item,"verify")}>Verify property association</button>}
          <Link className="text-button" href={"/workspace/contacts?contact=" + item.contact_id}>Contact</Link></div>
      </article>;
    })}</div>}
    {modal === "new" && <Dialog title="New inquiry" close={() => setModal(null)}><EditorForm close={() => setModal(null)} onSave={(form) =>
      run({ action:"lead.create", contactId:field(form,"contact"), ownerId:field(form,"owner") || null, message:field(form,"message"), source:field(form,"source"), listingId:field(form,"listing") || null }, "Inquiry added")}>
      <label>Contact<select name="contact" required defaultValue=""><option value="">Choose contact</option>
        {data.contacts.filter((person) => person.status !== "archived").map((person) =>
          <option value={person.id} key={person.id}>{person.name} · {person.email || person.phone}</option>)}</select></label>
      <Link className="text-button" href="/workspace/contacts">Add a new contact</Link>
      <OwnerPicker data={data} owner={member.id}/>
      <label>Listing<select name="listing" defaultValue={query?.listingId ?? ""}><option value="">No listing selected</option>
        {data.listings.map((item) => <option value={item.id} key={item.id}>{item.address}</option>)}</select></label>
      <label>Source<input name="source" required maxLength={120} placeholder="Referral, phone call, or event"/></label>
      <label>Inquiry<textarea name="message" required rows={4} maxLength={8000}/></label>
    </EditorForm></Dialog>}
    {modal === "edit" && lead && <Dialog title="Update inquiry" close={() => setModal(null)}><EditorForm close={() => setModal(null)} onSave={(form) =>
      run({ action:"lead.update", id:lead.id, ownerId:field(form,"owner") || null,
        state:field(form,"state") as "new"|"working"|"closed", note:field(form,"note") }, "Inquiry updated")}>
      <OwnerPicker data={data} owner={lead.owner_id}/>
      <label>Status<select name="state" defaultValue={lead.state}><option value="new">New</option><option value="working">Working</option><option value="closed">Closed</option></select></label>
      <label>Note<textarea name="note" rows={3} maxLength={500} defaultValue={lead.resolution_note}/></label>
    </EditorForm></Dialog>}
    {modal === "convert" && lead && <Dialog title="Convert to deal" close={() => setModal(null)}><EditorForm close={() => setModal(null)} button="Create deal" onSave={(form) =>
      run({ action:"lead.convert", id:lead.id, title:field(form,"title"), stageId:field(form,"stage"), amountCents:Math.round(Number(field(form,"amount"))*100) }, "Inquiry converted")}>
      <p>The deal keeps the contact and assigned teammate. The inquiry stays on the contact’s timeline.</p>
      <label>Deal name<input name="title" required maxLength={120} defaultValue={person ? (person.name + " inquiry").slice(0,120) : ""}/></label>
      <div className="form-grid"><label>Pipeline stage<select name="stage" required>
        {(["buyer","seller"] as const).map((pipeline) => <optgroup key={pipeline} label={pipeline === "buyer" ? "Buyer" : "Seller"}>
          {data.stages.filter((stage) => stage.outcome === "open" && stage.pipeline === pipeline)
            .map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</optgroup>)}</select></label>
        <label>Value (USD)<input name="amount" type="number" min={0} step=".01"/></label></div>
    </EditorForm></Dialog>}
    {modal === "verify" && lead && <Dialog title="Verify property association" close={() => setModal(null)}>
      <EditorForm close={() => setModal(null)} button="Record verification" onSave={(form) =>
        run({action:"lead.verifyProperty",id:lead.id,evidence:field(form,"evidence")},"Property association verified")}>
        <p>Record evidence that this contact is associated with the property. Marketing still requires separate permission and approval.</p>
        <label>Evidence reference<input name="evidence" required maxLength={500}/></label>
      </EditorForm>
    </Dialog>}
    {modal === "showing" && lead && <Dialog title="Manage showing" close={() => setModal(null)}>
      <EditorForm close={() => setModal(null)} onSave={(form) => run({action:"showing.save",id:lead.id,
        status:field(form,"status") as NonNullable<Lead["showing_status"]>,
        when:field(form,"time") ? workspaceInstant(field(form,"time"),data.settings.timezone) : null},"Showing updated")}>
        {lead.preferred_at && <p>Requested time · {readDate(lead.preferred_at,data.settings.timezone,true)}</p>}
        <label>Showing status<select name="status" defaultValue={lead.showing_status ?? "confirmed"}>
          <option value="requested">Requested</option><option value="confirmed">Confirmed</option>
          <option value="completed">Completed</option><option value="cancelled">Canceled</option></select></label>
        <label>Confirmed time <small>{data.settings.timezone}</small><input name="time" type="datetime-local"
          defaultValue={workspaceInput(lead.confirmed_at ?? lead.preferred_at,data.settings.timezone)}/></label>
      </EditorForm>
    </Dialog>}
  </>;
}
