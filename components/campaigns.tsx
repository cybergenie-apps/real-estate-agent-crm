"use client";

import StarterKit from "@tiptap/starter-kit";
import { EditorContent, useEditor } from "@tiptap/react";
import { Temporal } from "@js-temporal/polyfill";
import { Bold, Clock3, Eye, Heading2, Italic, Link2, List, ListOrdered, Mail, Play, Plus, Reply, Send, Waypoints } from "lucide-react";
import { useRef, useState } from "react";
import type { CustomField } from "@/lib/fields";
import type { Member } from "@/lib/auth";
import type { BroadcastView, DeliveryReviews, EmailView, InboundView, Recipient, TemplateView, Workspace } from "@/lib/workspace";
import { parseScope, PropertyPicker } from "./property-picker";
import { CampaignResults } from "./campaign-tools";
import { JourneyEditor } from "./journey-editor";
import { Badge, Dialog, EditorForm, Empty, field, PageHeading, readDate, SearchBox, Status, useOperation } from "./ui";

const tabs = ["Journeys", "Broadcasts", "Templates", "Reply inbox", "Delivery"] as const;
type Tab = typeof tabs[number];

function TemplateEditor({ template, custom, close }: { template?: TemplateView; custom:CustomField[]; close: () => void }) {
  const run = useOperation();
  const [linking, setLinking] = useState(false);
  const [link, setLink] = useState("");
  const editor = useEditor({ extensions: [StarterKit.configure({ heading: { levels: [2, 3] },
    link: { openOnClick: false, defaultProtocol: "https" }, code: false, codeBlock: false, horizontalRule: false })],
    content: template?.html ?? "", immediatelyRender: false,
    editorProps: { attributes: { "aria-label": "Email body", role: "textbox", "aria-multiline": "true" } },
  });
  return <Dialog title={template ? "Edit email template" : "New email template"} close={close} wide><EditorForm close={close} onSave={(form) =>
    run({ action: "template.save", id: template?.id, name: field(form, "name"), subject: field(form, "subject"), html: editor?.getHTML() ?? "" }, "Template saved")}>
    <label>Template name<input name="name" defaultValue={template?.name} required maxLength={120}/></label>
    <label>Subject line<input name="subject" defaultValue={template?.subject} required maxLength={200} placeholder="Quick follow-up, {{first_name}}"/></label>
    <div className="rich-editor">
      <div className="editor-toolbar" aria-label="Email formatting">
        <button type="button" className="icon-button" aria-label="Bold" onClick={() => editor?.chain().focus().toggleBold().run()}><Bold size={17}/></button>
        <button type="button" className="icon-button" aria-label="Italic" onClick={() => editor?.chain().focus().toggleItalic().run()}><Italic size={17}/></button>
        <button type="button" className="icon-button" aria-label="Heading" onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}><Heading2 size={18}/></button>
        <button type="button" className="icon-button" aria-label="Bulleted list" onClick={() => editor?.chain().focus().toggleBulletList().run()}><List size={18}/></button>
        <button type="button" className="icon-button" aria-label="Numbered list" onClick={() => editor?.chain().focus().toggleOrderedList().run()}><ListOrdered size={18}/></button>
        <button type="button" className="icon-button" aria-label="Add link" aria-expanded={linking} onClick={() => setLinking(!linking)}><Link2 size={18}/></button>
        <label className="sr-only" htmlFor="merge-field">Insert merge field</label>
        <select id="merge-field" value="" onChange={(event) => {
          if (event.target.value) editor?.chain().focus().insertContent("{{" + event.target.value + "}}").run();
        }}><option value="">Insert field…</option><option value="first_name">First name</option><option value="name">Full name</option>
          <option value="email">Email</option><option value="business_name">Business name</option>
          <option value="listing_address">Listing address</option><option value="event_date">Open-house date</option>
          {custom.map((item) => <option key={item.key} value={"custom." + item.key}>{item.label}</option>)}</select>
      </div>
      {linking && <div className="editor-toolbar"><label className="sr-only" htmlFor="editor-link">HTTPS link</label>
        <input id="editor-link" value={link} type="url" placeholder="https://example.com" onChange={(event) => setLink(event.target.value)}/>
        <button type="button" className="button small" disabled={!link.startsWith("https://")} onClick={() => {
          if (editor?.state.selection.empty) editor?.chain().focus().insertContent({ type: "text", text: link, marks: [{ type: "link", attrs: { href: link } }] }).run();
          else editor?.chain().focus().setLink({ href: link }).run();
          setLink(""); setLinking(false);
        }}>Insert link</button></div>}
      <EditorContent editor={editor}/>
    </div>
    <p className="muted-copy">Merge fields work in the subject and body. Campaign emails automatically include your mailing address and unsubscribe link.</p>
  </EditorForm></Dialog>;
}

function TemplatePreview({ template, data, manager, close }: { template: TemplateView; data: Workspace; manager: boolean; close: () => void }) {
  const run = useOperation();
  const [contactId, setContact] = useState("");
  const [scope,setScope] = useState("");
  const [preview, setPreview] = useState<{ subject: string; html: string }>();
  const [recipient, setRecipient] = useState(data.mode === "demo" ? "qa@cedar.example" : "");
  const [testing, setTesting] = useState(false);
  return <Dialog title="Personalized email preview" close={close} wide><div className="dialog-body form-stack">
    <label>Preview as<select value={contactId} onChange={(event) => { setContact(event.target.value); setPreview(undefined); }}>
      <option value="">Choose a contact</option>{data.contacts.map((contact) => <option key={contact.id} value={contact.id}>{contact.name}</option>)}</select></label>
    <PropertyPicker data={data} value={scope} onChange={(value) => {setScope(value);setPreview(undefined);}}/>
    <button className="button" disabled={!contactId} onClick={async () => setPreview(await run({ action: "template.preview", id: template.id, contactId, property:parseScope(scope) }))}>
      <Eye size={16}/> Generate preview</button>
    {preview && <div className="email-preview"><strong>{preview.subject}</strong>
      <iframe title="Email content preview" sandbox="" srcDoc={'<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>body{color:#1d312a;font:15px/1.55 system-ui;margin:14px}a{color:#125748}</style>' + preview.html + '</html>'}/></div>}
    {manager && preview && <form className="inline-form" onSubmit={async (event) => {
      event.preventDefault(); setTesting(true);
      try { await run({ action: "template.test", id: template.id, contactId, recipient, property:parseScope(scope) }, "Test email queued"); }
      finally { setTesting(false); }
    }}><label>Approved test recipient<input type="email" required value={recipient} onChange={(event) => setRecipient(event.target.value)}/></label>
      <button className="button" disabled={testing || data.mode === "disabled"}><Send size={16}/> Queue test email</button></form>}
  </div></Dialog>;
}

function Templates({ data, manager }: { data: Workspace; manager: boolean }) {
  const run=useOperation();
  const [editing, setEditing] = useState<TemplateView | "new" | null>(null);
  const [previewing, setPreviewing] = useState<TemplateView | null>(null);
  return <>
    <div className="section-actions"><button className="button primary" onClick={() => setEditing("new")}><Plus size={17}/> New template</button></div>
    {data.templates.length ? <div className="card-grid">{data.templates.map((template) => <article key={template.id} className="panel campaign-card">
      <span className="tile-icon violet"><Mail size={20}/></span><h2>{template.name}</h2><p>{template.subject}</p>
      <div className="button-row"><button className="button small" onClick={() => setEditing(template)}>Edit draft</button>
        <button className="text-button" onClick={() => setPreviewing(template)}>Preview <Eye size={16}/></button>
        <button className="text-button" onClick={() => run({action:"campaign.duplicate",entity:"template",id:template.id},"Template copied")}>Duplicate</button></div>
    </article>)}</div> : <Empty>Write a reusable email template to start a journey or broadcast.</Empty>}
    {editing && <TemplateEditor template={editing === "new" ? undefined : editing} custom={data.fields.filter((item) => item.active && item.entity==="contact")} close={() => setEditing(null)}/>}
    {previewing && <TemplatePreview template={previewing} data={data} manager={manager} close={() => setPreviewing(null)}/>}
  </>;
}

type Audience = { entries: Recipient[]; total: number; first: string | null; last: string | null; available: number; quotaDay: string; previewToken: string };
function RecipientTable({ entries }: { entries: Recipient[] }) {
  return entries.length ? <div className="table-scroll preview-table"><table><thead><tr><th>Contact</th><th>Email</th><th>Eligibility</th></tr></thead>
    <tbody>{entries.map((person) => <tr key={person.id}><td>{person.name}</td><td>{person.email}</td><td>
      <Badge tone={person.reason === "Eligible" ? "good" : "alert"}>{person.reason}</Badge></td></tr>)}</tbody></table></div> : <Empty>No contacts match this segment.</Empty>;
}

function BroadcastReview({ broadcast, data, manager, close }: { broadcast: BroadcastView; data: Workspace; manager: boolean; close: () => void }) {
  const run = useOperation();
  const [when, setWhen] = useState("");
  const [view, setView] = useState<Audience>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function go(approve: boolean) {
    let scheduledAt: string | null = null;
    setError("");
    if (when) {
      try { scheduledAt = Temporal.PlainDateTime.from(when).toZonedDateTime(data.settings.timezone, { disambiguation: "reject" }).toInstant().toString(); }
      catch { setError("Choose a valid, unambiguous date and time in your business time zone."); return; }
    }
    setBusy(true);
    try {
      if (approve && view) {
        if (await run({ action: "broadcast.approve", id: broadcast.id, scheduledAt, previewToken: view.previewToken }, "Broadcast approved and scheduled")) close();
      } else {
        setView(await run<Audience>({ action: "broadcast.preview", id: broadcast.id, scheduledAt }));
      }
    } finally { setBusy(false); }
  }
  const audience = broadcast.audience ?? view?.entries;
  return <Dialog title={broadcast.status === "draft" ? "Review broadcast audience" : "Approved audience"} close={close} wide>
    <div className="dialog-body form-stack"><h3>{broadcast.name}</h3>
      {broadcast.status === "draft" ? <>
        {(broadcast.listing_id || broadcast.open_house_id) && <p>Property audiences require a confirmed or team-recorded association. Older records may have unknown verification.</p>}
        <label>Send after <small>Optional · {data.settings.timezone}</small><input type="datetime-local" value={when}
          onChange={(event) => { setWhen(event.target.value); setView(undefined); }}/></label>
        {error && <p role="alert" className="form-error">{error}</p>}
        <button className="button" disabled={busy} onClick={() => go(false)}><Eye size={16}/> Preview audience</button>
      </> : broadcast.scheduled_at && <p>Approved for {readDate(broadcast.scheduled_at, data.settings.timezone, true)}.</p>}
      {audience && <>
        <p><strong>{audience.filter((row) => row.reason === "Eligible").length} eligible</strong> · {audience.filter((row) => row.reason !== "Eligible").length} excluded</p>
        <RecipientTable entries={audience}/>
      </>}
      {view && view.first && <p className="notice"><Clock3 size={16}/> {view.available} sends available on {view.quotaDay} UTC.
        Send window {readDate(view.first,data.settings.timezone,true)} to {readDate(view.last,data.settings.timezone,true)}.
        {view.total > view.available && " Choose a smaller audience or a later date."}</p>}
      {manager && broadcast.status === "draft" && <button className="button primary"
        disabled={busy || !view?.total || view.total > view.available || data.mode === "disabled"}
        onClick={() => go(true)}><Send size={16}/> Approve and schedule</button>}
      {manager && broadcast.status === "approved" && <button className="button destructive" onClick={async () => {
        if (await run({ action: "broadcast.cancel", id: broadcast.id }, "Future broadcast emails stopped")) close();
      }}>Stop future sends</button>}
    </div>
  </Dialog>;
}

function Broadcasts({ data, manager }: { data: Workspace; manager: boolean }) {
  const run = useOperation();
  const [editing, setEditing] = useState<BroadcastView | "new" | null>(null);
  const [review, setReview] = useState<BroadcastView | null>(null);
  const [report,setReport] = useState<BroadcastView|null>(null);
  const item = editing === "new" ? undefined : editing ?? undefined;
  return <>
    <div className="section-actions"><button className="button primary" onClick={() => setEditing("new")}><Plus size={17}/> New broadcast</button></div>
    {!data.broadcasts.length ? <Empty>Schedule a one-time email to a saved segment of opted-in contacts.</Empty> :
      <div className="card-grid">{data.broadcasts.map((broadcast) => <article className="panel campaign-card" key={broadcast.id}>
        <div className="card-heading"><span className="tile-icon green"><Send size={19}/></span><Status value={broadcast.status}/></div>
        <h2>{broadcast.name}</h2><p>{data.segments.find((segment) => segment.id === broadcast.segment_id)?.name ?? "Saved segment"}</p>
        <div className="button-row">{broadcast.status === "draft" && <button className="button small" onClick={() => setEditing(broadcast)}>Edit draft</button>}
          <button className="text-button" onClick={() => setReview(broadcast)}>{broadcast.status === "draft" ? "Review audience" : "View audience"}</button>
          <button className="text-button" onClick={() => run({action:"campaign.duplicate",entity:"broadcast",id:broadcast.id},"Broadcast copied as a draft")}>Duplicate</button>
          {broadcast.status!=="draft" && <button className="text-button" onClick={() => setReport(broadcast)}>View results</button>}</div>
      </article>)}</div>}
    {editing && <Dialog title={item ? "Edit broadcast" : "New broadcast"} close={() => setEditing(null)}><EditorForm close={() => setEditing(null)}
      onSave={(form) => run({ action: "broadcast.save", id: item?.id, name: field(form, "name"),
        segmentId: field(form, "segment"), templateId: field(form, "template"), property:parseScope(field(form,"property")) }, "Broadcast draft saved")}>
      <label>Broadcast name<input name="name" defaultValue={item?.name} required maxLength={120}/></label>
      <label>Saved segment<select name="segment" defaultValue={item?.segment_id ?? ""} required><option value="">Choose a segment</option>
        {data.segments.map((segment) => <option value={segment.id} key={segment.id}>{segment.name}</option>)}</select></label>
      <label>Template<select name="template" defaultValue={item?.template_id ?? ""} required><option value="">Choose a template</option>
        {data.templates.map((template) => <option value={template.id} key={template.id}>{template.name}</option>)}</select></label>
      <PropertyPicker data={data} defaultValue={item?.open_house_id ? "open-house:" + item.open_house_id : item?.listing_id ? "listing:" + item.listing_id : ""}/>
      {(!data.segments.length || !data.templates.length) && <p className="muted-copy">Save a segment under Contacts and an email under Templates first.</p>}
    </EditorForm></Dialog>}
    {report && <CampaignResults entity="broadcast" id={report.id} name={report.name} manager={manager} close={() => setReport(null)}/>}
    {review && <BroadcastReview broadcast={review} data={data} manager={manager} close={() => setReview(null)}/>}
  </>;
}

function Inbox({ data }: { data: Workspace }) {
  const run = useOperation();
  const [selected, setSelected] = useState("");
  const item = data.inbound.find((row) => row.id === selected) ?? data.inbound[0];
  const [body, setBody] = useState("");
  const intent = useRef<{ body:string; id:string; inbound:string } | null>(null);
  const [busy, setBusy] = useState(false);
  function show(item: InboundView) { setSelected(item.id); setBody(""); }
  return data.inbound.length ? <div className="inbox-grid">
    <div className="panel inbox-list" aria-label="Replies">{data.inbound.map((row) => <button className={item.id === row.id ? "picked" : ""} key={row.id} onClick={() => show(row)}>
      <span><strong>{row.name}</strong><time>{readDate(row.received_at, data.settings.timezone)}</time></span><span>{row.subject || "Incoming reply"}</span>
      <Status value={row.state}/></button>)}</div>
    <section className="panel inbox-detail">
      <div className="card-heading"><div><h2>{item.subject || "Incoming reply"}</h2><p>{item.sender}</p></div><Status value={item.state}/></div>
      <p className="message-body">{item.body || item.note || "Waiting for the message body."}</p>
      {item.state === "review" && <div className="button-row">
        <button className="button primary" onClick={() => run({ action: "inbound.review", id: item.id, stop: true }, "Matching sequence stopped")}>Mark as human reply</button>
        <button className="button" onClick={() => run({ action: "inbound.review", id: item.id, stop: false }, "Reply dismissed and hold removed")}>Dismiss and allow follow-up</button></div>}
      {item.state === "matched" && item.can_reply && <form className="form-stack" onSubmit={async (event) => {
        event.preventDefault(); setBusy(true);
        try {
          if (!intent.current || intent.current.body!==body || intent.current.inbound!==item.id) {
            intent.current={ body,id:crypto.randomUUID(),inbound:item.id };
          }
          if (await run({ action:"inbound.reply",id:item.id,body,intentId:intent.current.id }, "Reply queued in this thread")) {
            setBody("");intent.current=null;
          }
        }
        finally { setBusy(false); }
      }}>
        <label>Reply in this thread<textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder="Write a reply" rows={4} maxLength={8000} required/></label>
        <div className="button-row"><button className="button primary" disabled={busy || !body.trim() || data.mode === "disabled"}><Reply size={17}/> Queue reply</button>
          {item.replied_at && <small>Last reply queued {readDate(item.replied_at, data.settings.timezone, true)}</small>}</div>
      </form>}
    </section>
  </div> : <Empty>Replies to emails sent from this workspace will appear here.</Empty>;
}

function Delivery({ data, manager }: { data: Workspace; manager: boolean }) {
  const run = useOperation();
  const [filter, setFilter] = useState("");
  const [resolving, setResolving] = useState<EmailView | null>(null);
  const [reviewMode,setReviewMode] = useState(false);
  const [reviews,setReviews] = useState<DeliveryReviews>();
  const [reviewSearch,setReviewSearch] = useState("");
  const [busy,setBusy] = useState(false);
  async function loadReviews(page:number,search:string) {
    if (busy) return;
    setBusy(true);
    setReviews(undefined);
    try {
      const result = await run<DeliveryReviews>({action:"outbox.reviews",page,search});
      if (result) { setReviews(result);setReviewSearch(search); }
    } finally { setBusy(false); }
  }
  const mail = reviewMode ? reviews?.rows ?? [] : data.outbox.filter((item) => (item.recipient + " " + item.kind + " " + item.subject + " " + item.state).toLowerCase().includes(filter.toLowerCase()));
  return <><div className="panel table-panel">
    {manager && <div className="table-tools">
      <button className={"button small"+(!reviewMode?" primary":"")} aria-pressed={!reviewMode} disabled={busy} onClick={() => {setReviewMode(false);setFilter("");}}>Recent delivery</button>
      <button className={"button small"+(reviewMode?" primary":"")} aria-pressed={reviewMode} disabled={busy} onClick={() => {
        setReviewMode(true);setFilter("");void loadReviews(1,"");
      }}>Needs review</button>
    </div>}
    {reviewMode ? <form className="table-tools" onSubmit={(event) => {event.preventDefault();void loadReviews(1,filter);}}>
      <SearchBox label="Search delivery reviews" value={filter} onChange={setFilter}/>
      <button className="button small" disabled={busy}>Search</button>
    </form> : <div className="table-tools"><SearchBox label="Search delivery history" value={filter} onChange={setFilter}/><span className="table-count">Latest {data.outbox.length} {data.outbox.length === 1 ? "message" : "messages"}</span></div>}
    {busy && reviewMode && <p className="notice" role="status">Loading delivery reviews…</p>}
    {mail.length ? <div className="table-scroll delivery-table" role="region" aria-label="Delivery messages" tabIndex={0}><table><thead><tr><th>Message</th><th>Recipient</th><th>Delivery</th><th>Queued</th>
      {data.tracking && <th>Engagement</th>}<th><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{mail.map((item) => <tr key={item.id}>
        <td><strong>{item.subject}</strong><small className="capital">{item.kind === "direct" ? "One-to-one" : item.kind}</small></td><td>{item.recipient}</td>
        <td><Status value={item.state}/>{item.note && <small>{item.note}</small>}</td><td>{readDate(item.created_at, data.settings.timezone, true)}</td>
        {data.tracking && <td>{item.kind === "test" ? "—" : [item.opened_at && "Opened", item.clicked_at && "Clicked"].filter(Boolean).join(" · ") || "No events recorded"}</td>}
        <td>{manager && item.state === "review" && <button className="button small" disabled={busy} onClick={() => setResolving(item)}>Review outcome</button>}
          {data.mode === "demo" && item.state === "simulated" && ["journey", "broadcast", "reply", "direct"].includes(item.kind) &&
            <button className="button small" onClick={() => run({ action: "demo.reply", id: item.id }, "Incoming reply simulated")}>Simulate reply</button>}
          {item.demo_link && <a className="text-button" href={item.demo_link} target="_blank" rel="noreferrer">{item.kind === "receipt" ? "Open demo property confirmation" : "Open demo confirmation"}</a>}</td>
      </tr>)}</tbody></table></div> : !busy && <Empty>{reviewMode && !reviews ? "Could not load delivery reviews. Try searching again." : "No matching messages."}</Empty>}
    {reviewMode && reviews && <div className="table-tools">
      <button className="button small" disabled={busy || reviews.page<=1} onClick={() => loadReviews(reviews.page-1,reviewSearch)}>Previous</button>
      <span>{reviews.matching} matching · Page {reviews.page}</span>
      <button className="button small" disabled={busy || reviews.page*reviews.pageSize>=reviews.matching} onClick={() => loadReviews(reviews.page+1,reviewSearch)}>Next</button>
    </div>}
  </div>
  {resolving && <Dialog title="Resolve delivery outcome" close={() => setResolving(null)}><EditorForm close={() => setResolving(null)}
    onSave={async (form) => {
      const result = await run({ action: "outbox.resolve", id: resolving.id, providerId: field(form, "provider") || null }, "Outcome recorded");
      if (result && reviewMode) await loadReviews(reviews?.page ?? 1,reviewSearch);
      return result;
    }} button="Record outcome">
    <p>Look up the message in Resend first. Enter its provider email ID if it was accepted, or leave the field blank after confirming there is no send to record.</p>
    <label>Verified Resend email ID<input name="provider" defaultValue={resolving.provider_id ?? ""}/></label>
    <label className="check-label"><input type="checkbox" required/> I checked the provider’s records.</label>
  </EditorForm></Dialog>}</>;
}

export function Campaigns({ data, member }: { data: Workspace; member: Member }) {
  const manager = member.role !== "staff";
  const [tab, setTab] = useState<Tab>("Journeys");
  const [editing, setEditing] = useState<string | null>(null);
  const [ticking, setTicking] = useState(false);
  const run = useOperation();
  const selected = data.journeys.find((item) => item.id === editing);
  const replies = data.inbound.filter((item) => item.state === "review").length;
  return <>
    <PageHeading title="Campaigns" description="Build email follow-ups, review replies, and see what was delivered."
      actions={data.mode === "demo" && manager && <button className="button" disabled={ticking} onClick={async () => {
        setTicking(true);
        try {
          const result = await run<{ processed: number }>({ action: "demo.tick" }, "Email simulator processed the queue");
          if (result) setTab("Delivery");
        } finally { setTicking(false); }
      }}><Play size={16}/> {ticking ? "Running simulator…" : "Run email simulator"}</button>}/>
    <nav className="tabs" aria-label="Campaigns section">{tabs.map((name) => <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
      {name}{name === "Reply inbox" && replies > 0 && <Badge tone="alert">{replies}</Badge>}</button>)}</nav>
    {tab === "Journeys" && (editing ? <JourneyEditor key={editing} current={selected} data={data} manager={manager} close={() => setEditing(null)}/> :
      <><div className="section-actions"><button className="button primary" onClick={() => setEditing("new")}><Plus size={17}/> New journey</button></div>
        {data.journeys.length ? <div className="card-grid">{data.journeys.map((journey) => <article className="panel campaign-card" key={journey.id}>
          <div className="card-heading"><span className="tile-icon green"><Waypoints size={21}/></span><Status value={journey.status}/></div>
          <h2>{journey.name}</h2><p>{journey.revision ? "Version " + journey.revision + " · " : ""}{journey.draft.nodes.length} steps</p>
          <div className="campaign-counts"><span><strong>{journey.active}</strong> active</span><span><strong>{journey.finished}</strong> finished</span>
            <span><strong>{journey.stopped}</strong> stopped</span></div>
          <div className="button-row"><button className="button small" onClick={() => setEditing(journey.id)}>Open journey</button>
            <button className="text-button" onClick={() => run({action:"campaign.duplicate",entity:"journey",id:journey.id},"Journey copied as a draft")}>Duplicate</button></div>
        </article>)}</div> : <Empty>Build a journey to send a series of emails after a CRM event.</Empty>}
      </>)}
    {tab === "Broadcasts" && <Broadcasts data={data} manager={manager}/>}
    {tab === "Templates" && <Templates data={data} manager={manager}/>}
    {tab === "Reply inbox" && <Inbox data={data}/>}
    {tab === "Delivery" && <Delivery data={data} manager={manager}/>}
  </>;
}
