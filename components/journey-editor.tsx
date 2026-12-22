"use client";

import { Background, Controls, ReactFlow, type Edge, type Node } from "@xyflow/react";
import { GitBranch, ListTodo, Play, Plus, Radio, Save, Send, Timer, Waypoints } from "lucide-react";
import { useState } from "react";
import { firstGraph, graphProblem, graphSchema, targets, type Graph, type Step, type Trigger } from "@/lib/domain";
import type { JourneyView, Workspace } from "@/lib/workspace";
import { parseScope,PropertyPicker,scopeValue } from "./property-picker";
import { CampaignResults, EnrollmentHistory, JourneySimulation } from "./campaign-tools";
import { Dialog, Empty, SearchBox, Status, useOperation } from "./ui";

const titles: Record<Step["kind"], string> = {
  start: "Start", email: "Send email", delay: "Delay", task:"Create task", if: "If / Else", wait: "Wait for CRM event", end: "End",
};
const icons = { start: Play, email: Send, delay: Timer, task:ListTodo, if: GitBranch, wait: Radio, end: Waypoints };
const events = { "consent.confirmed": "Website opt-in confirmed", "tag.added": "Contact tag added", "deal.stage": "Deal stage changed", "email.clicked":"Email clicked in this enrollment" };
const triggers = { manual:"Manual enrollment",segment:"Contact newly matches a segment", "property.received":"New inquiry or check-in for the selected property",
  "consent.confirmed":events["consent.confirmed"], "tag.added":events["tag.added"], "deal.stage":events["deal.stage"] };

function stepSummary(node: Step, data: Workspace) {
  if (node.kind === "email") return data.templates.find((template) => template.id === node.templateId)?.name ?? "Select a template";
  if (node.kind === "task") return node.title;
  if (node.kind === "delay") return node.days + (node.days === 1 ? " calendar day" : " calendar days");
  if (node.kind === "if") return node.condition.kind === "tag" ? "Tag · " + node.condition.value
    : "Stage · " + (data.stages.find((stage) => stage.id === node.condition.value)?.name ?? "Select a stage");
  if (node.kind === "wait") return events[node.event] + " · " + node.days + "d";
  return node.kind === "start" ? "Enrollment begins" : "Journey complete";
}

function canvas(graph: Graph, data: Workspace, selected: string) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const levels = new Map<string, number>();
  const order = graph.nodes.find((node) => node.kind === "start") ? [graph.nodes.find((node) => node.kind === "start")!.id] : [];
  for (const key of order) {
    const depth = levels.get(key) ?? 0;
    const item = byId.get(key);
    if (!item) continue;
    for (const target of targets(item)) {
      if (levels.has(target) || target === order[0] || !byId.has(target)) continue;
      levels.set(target, depth + 1);
      order.push(target);
    }
  }
  const across = new Map<number, number>();
  const finalLevel = Math.max(0, ...levels.values()) + 1;
  const nodes = graph.nodes.map((step): Node => {
    const col = step.kind === "start" ? 0 : levels.get(step.id) ?? finalLevel;
    const row = across.get(col) ?? 0;
    across.set(col, row + 1);
    const Icon = icons[step.kind];
    return {
      id: step.id, position: { x: col * 226, y: row * 126 }, selected: selected === step.id,
      className: "flow-node node-" + step.kind, sourcePosition: "right" as Node["sourcePosition"],
      targetPosition: "left" as Node["targetPosition"],
      data: { label: <span className="flow-label"><Icon size={15}/><span><strong>{titles[step.kind]}</strong><small>{stepSummary(step, data)}</small></span></span> },
    };
  });
  const edges = graph.nodes.flatMap((step) => targets(step).map((target, position): Edge => ({
    id: step.id + "-" + position, source: step.id, target, type: "smoothstep",
    label: step.kind === "wait" ? position ? "Timeout" : "Event" : step.kind === "if" ? position ? "No" : "Yes" : undefined,
    style: { stroke: "#608e80", strokeWidth: 1.7 },
  }))).filter((edge) => byId.has(edge.target));
  return { nodes, edges };
}

function EnrollmentForm({ journey, data, close }: { journey: JourneyView; data: Workspace; close: () => void }) {
  const run = useOperation();
  const [selection, setSelection] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [result, setResult] = useState<{ enrolled: number; skipped: number }>();
  const scope = journey.property;
  const audience = scope ? new Set(data.propertyVisits.filter((visit) =>
    (scope.kind === "listing" ? visit.listing_id : visit.open_house_id) === scope.id).map((visit) => visit.contact_id)) : null;
  const eligible = data.contacts.filter((item) => item.email && item.opted_in && !item.suppressed && item.status !== "archived"
    && (!audience || audience.has(item.id)));
  const rows = eligible.filter((item) => (item.name + " " + item.email).toLowerCase().includes(search.toLowerCase()));
  return <Dialog title="Enroll contacts" close={close}>
    <div className="dialog-body form-stack"><p>Choose contacts who’ve opted in to receive email from this business.{scope && " Property enrollment requires a confirmed or team-recorded association."}</p>
      <SearchBox value={search} onChange={setSearch} label="Find eligible contacts"/>
      <div className="enrollment-choices">{rows.map((contact) => <label key={contact.id} className="check-label">
        <input type="checkbox" checked={selection.includes(contact.id)} onChange={(event) => {
          setSelection(event.target.checked ? [...selection, contact.id] : selection.filter((id) => id !== contact.id));
          setResult(undefined);
        }}/><span>{contact.name}<small>{contact.email}</small></span></label>)}
        {!rows.length && <Empty>No eligible contacts match.</Empty>}</div>
      {result && <p role="status">{result.enrolled} enrolled · {result.skipped} already enrolled or ineligible</p>}
      <button className="button primary" disabled={!selection.length || selection.length > 1000 || !!result} onClick={async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try { setResult(await run({ action: "journey.enroll", id: journey.id, contactIds: selection }, "Enrollment recorded")); }
        finally { button.disabled = false; }
      }}>Enroll {selection.length} {selection.length === 1 ? "contact" : "contacts"}</button>
    </div>
  </Dialog>;
}

export function JourneyEditor({ current, data, manager, close }: {
  current?: JourneyView; data: Workspace; manager: boolean; close: () => void;
}) {
  const run = useOperation();
  const [name, setName] = useState(current?.name ?? "");
  const [graph, setGraph] = useState(current?.draft ?? firstGraph);
  const [selected, setSelected] = useState(graph.nodes[0]?.id ?? "");
  const [enrolling, setEnrolling] = useState(false);
  const [tool,setTool] = useState<"preview"|"runs"|"results"|null>(null);
  const [busy, setBusy] = useState(false);
  const [addKind, setAddKind] = useState<Step["kind"]>("email");
  const active = graph.nodes.find((node) => node.id === selected) ?? graph.nodes[0];
  const problem = graphProblem(graph);
  const parsed = graphSchema.safeParse(graph);
  const dirty = !current || current.name !== name || !parsed.success
    || JSON.stringify(graphSchema.parse(current.draft)) !== JSON.stringify(parsed.data);
  const canvasData = canvas(graph, data, selected);
  const templateId = data.templates[0]?.id ?? "";

  function update(node: Step) { setGraph({ ...graph, nodes: graph.nodes.map((item) => item.id === node.id ? node : item) }); }
  function changeTrigger(kind: Trigger["kind"]) {
    const trigger: Trigger = kind === "segment" ? { kind, value: data.segments[0]?.id ?? "" }
      : kind === "deal.stage" ? { kind, value: data.stages[0]?.id ?? "" }
      : kind === "tag.added" ? { kind, value: "" } : { kind };
    setGraph({ ...graph, trigger });
  }
  function add() {
    if (graph.nodes.length >= 40 || addKind === "start") return;
    const id = crypto.randomUUID();
    const start = graph.nodes.find((item) => item.kind === "start");
    const next = active && "next" in active ? active.next : active && "yes" in active ? active.yes
      : graph.nodes.find((item) => item.kind === "end")?.id ?? start?.id ?? "end";
    const node: Step = addKind === "email" ? { id, kind: addKind, templateId, next }
      : addKind === "delay" ? { id, kind: addKind, days: 1, next }
      : addKind === "task" ? { id, kind:addKind, title:"Follow up with contact", ownerId:null, days:0,next }
      : addKind === "if" ? { id, kind: addKind, condition: { kind: "tag", value: "interested" }, yes: next, no: next }
      : addKind === "wait" ? { id, kind: addKind, event: "tag.added", days: 2, yes: next, no: next }
      : { id, kind: "end" };
    const previous = active?.kind === "end" ? graph.nodes.find((item) => targets(item).includes(active.id)) : active;
    const connected = graph.nodes.map((item): Step => {
      if (item.id !== previous?.id) return item;
      if ("next" in item) return { ...item, next: id };
      if ("yes" in item) return { ...item, yes: id };
      return item;
    });
    if (node.kind === "end" && previous && "next" in previous && graph.nodes.filter((item) => targets(item).includes(previous.next)).length === 1
      && graph.nodes.some((item) => item.id === previous.next && item.kind === "end")) {
      setGraph({ ...graph, nodes: [...connected.filter((item) => item.id !== previous.next), node] });
    } else setGraph({ ...graph, nodes: [...connected, node] });
    setSelected(id);
  }
  function remove() {
    if (!active || active.kind === "start" || graph.nodes.length <= 2) return;
    const replacement = targets(active)[0] ?? graph.nodes.find((node) => node.kind === "end" && node.id !== active.id)?.id;
    if (!replacement) return;
    setGraph({ ...graph, nodes: graph.nodes.filter((node) => node.id !== active.id).map((node): Step =>
      "next" in node ? { ...node, next: node.next === active.id ? replacement : node.next }
        : "yes" in node ? { ...node, yes: node.yes === active.id ? replacement : node.yes, no: node.no === active.id ? replacement : node.no }
          : node) });
    setSelected(graph.nodes[0].id);
  }
  function destination(label: string, value: string, change: (id: string) => void) {
    return <label>{label}<select value={value} onChange={(event) => change(event.target.value)}>
      {graph.nodes.filter((node) => node.id !== active.id && node.kind !== "start").map((node) =>
        <option key={node.id} value={node.id}>{titles[node.kind]} · {stepSummary(node, data)}</option>)}</select></label>;
  }
  return <>
    <section className="panel editor-panel">
      <header className="editor-head"><button className="text-button" onClick={close}>← All journeys</button>
        {current && <span><Status value={current.status}/> {current.revision && <small>Version {current.revision}</small>}</span>}</header>
      <form className="editor-name" onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        try { const result = await run<{ id: string }>({ action: "journey.save", id: current?.id, name, graph }, "Journey draft saved");
          if (result && !current) close(); }
        finally { setBusy(false); }
      }}><label>Journey name<input value={name} onChange={(event) => setName(event.target.value)} required maxLength={120} placeholder="New inquiry follow-up"/></label>
        <button className="button" disabled={busy}><Save size={16}/> Save draft</button>
      </form>
      <div className="journey-grid">
        <div className="flow-column">
          <div className="flow-toolbar"><label className="sr-only" htmlFor="step-kind">Step type</label><select id="step-kind" value={addKind}
            onChange={(event) => setAddKind(event.target.value as Step["kind"])}>{Object.entries(titles).filter(([kind]) => kind !== "start")
              .map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</select>
            <button className="button small" onClick={add} disabled={graph.nodes.length >= 40}><Plus size={16}/> Add step</button></div>
          <div className="flow-canvas" aria-label="Journey diagram"><ReactFlow key={canvasData.nodes.map((node) => node.id).join("")} {...canvasData}
            fitView fitViewOptions={{ padding: 0.16, maxZoom: 1.1 }} nodesDraggable={false} nodesConnectable={false}
            onNodeClick={(_, node) => setSelected(node.id)} minZoom={0.15} panOnScroll preventScrolling={false}>
            <Background gap={18} color="#c9d7cf"/><Controls showInteractive={false}/></ReactFlow></div>
          <div className="flow-steps" aria-label="Journey steps">{graph.nodes.map((node, index) =>
            <button className="button small" key={node.id} aria-pressed={node.id === active.id} onClick={() => setSelected(node.id)}>
              {index + 1}. {titles[node.kind]}</button>)}</div>
        </div>
        <aside className="step-settings">
          <h3>{titles[active.kind]}</h3>
          {active.kind === "start" && <><label>Enrollment trigger<select value={graph.trigger.kind}
            onChange={(event) => changeTrigger(event.target.value as Trigger["kind"])}>{Object.entries(triggers)
              .map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
            {graph.trigger.kind === "segment" && <label>Saved segment<select value={graph.trigger.value} onChange={(event) => setGraph({ ...graph, trigger: { kind: "segment", value: event.target.value } })}>
              <option value="">Choose a segment</option>{data.segments.map((segment) => <option key={segment.id} value={segment.id}>{segment.name}</option>)}</select></label>}
            {graph.trigger.kind === "tag.added" && <label>Tag<input value={graph.trigger.value} onChange={(event) => setGraph({ ...graph, trigger: { kind: "tag.added", value: event.target.value } })}/></label>}
            {graph.trigger.kind === "deal.stage" && <label>Stage<select value={graph.trigger.value} onChange={(event) => setGraph({ ...graph, trigger: { kind: "deal.stage", value: event.target.value } })}>
              <option value="">Choose a stage</option>{data.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.pipeline === "buyer" ? "Buyer" : "Seller"} · {stage.name}</option>)}</select></label>}
            <label>Exit goal<select value={graph.exit?.kind ?? ""} onChange={(event) => setGraph({ ...graph,exit:
              event.target.value==="tag" ? {kind:"tag",value:"customer"} :
              event.target.value==="stage" ? {kind:"stage",value:data.stages[0]?.id ?? ""} : null })}>
              <option value="">No additional goal</option><option value="tag">Contact has a tag</option><option value="stage">A deal reaches a stage</option></select></label>
            {graph.exit?.kind==="tag" && <label>Exit tag<input value={graph.exit.value}
              onChange={(event) => setGraph({...graph,exit:{kind:"tag",value:event.target.value}})}/></label>}
            {graph.exit?.kind==="stage" && <label>Exit stage<select value={graph.exit.value}
              onChange={(event) => setGraph({...graph,exit:{kind:"stage",value:event.target.value}})}>
              {data.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.pipeline === "buyer" ? "Buyer" : "Seller"} · {stage.name}</option>)}</select></label>}
          </>}
          {active.kind === "email" && <label>Template<select value={active.templateId} onChange={(event) => update({ ...active, templateId: event.target.value })}>
            <option value="">Choose a template</option>{data.templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}</select></label>}
          {active.kind==="task" && <><label>Task title<input value={active.title} maxLength={120}
            onChange={(event) => update({...active,title:event.target.value})}/></label>
            <label>Assign task to<select value={active.ownerId ?? ""} onChange={(event) => update({...active,ownerId:event.target.value||null})}>
              <option value="">Unassigned</option>{data.members.filter((item) => item.active || item.id===active.ownerId).map((item) =>
                <option key={item.id} value={item.id}>{item.name}{!item.active && " (inactive)"}</option>)}</select></label>
            <label>Days until due<input type="number" min={0} max={365} value={active.days} onChange={(event) => update({...active,days:Number(event.target.value)})}/></label></>}
          {(active.kind === "delay" || active.kind === "wait") && <label>Calendar days<input type="number" min={1} max={365}
            value={active.days || ""} onChange={(event) => update({ ...active, days: Number(event.target.value) })}/></label>}
          {active.kind === "if" && <><label>Check<select value={active.condition.kind} onChange={(event) => update({ ...active,
            condition: event.target.value === "tag" ? { kind: "tag", value: "interested" } : { kind: "stage", value: data.stages[0]?.id ?? "" } })}>
            <option value="tag">Has a tag</option><option value="stage">Has a deal in a stage</option></select></label>
            {active.condition.kind === "tag" ? <label>Tag<input value={active.condition.value}
              onChange={(event) => update({ ...active, condition: { kind: "tag", value: event.target.value } })}/></label>
              : <label>Stage<select value={active.condition.value} onChange={(event) => update({ ...active, condition: { kind: "stage", value: event.target.value } })}>
                {data.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.pipeline === "buyer" ? "Buyer" : "Seller"} · {stage.name}</option>)}</select></label>}</>}
          {active.kind === "wait" && <label>CRM event<select value={active.event} onChange={(event) => update({ ...active, event: event.target.value as typeof active.event })}>
            {Object.entries(events).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</select></label>}
          {"next" in active && destination("Then", active.next, (next) => update({ ...active, next }))}
          {"yes" in active && <>{destination(active.kind === "wait" ? "When the event occurs" : "If yes", active.yes, (yes) => update({ ...active, yes }))}
            {destination(active.kind === "wait" ? "At timeout" : "If no", active.no, (no) => update({ ...active, no }))}</>}
          {active.kind !== "start" && graph.nodes.length > 2 && <button className="text-button destructive" onClick={remove}>Remove step</button>}
        </aside>
      </div>
      <div className="editor-footer"><PropertyPicker data={data} value={scopeValue(graph.property)}
        onChange={(value) => setGraph({...graph,property:parseScope(value)})}/></div>
      <footer className="editor-footer">
        <div><p>{problem ?? (dirty ? "Save this draft before publishing." : "Ready to publish.")}</p>
          {current?.revision && <small>{current.active} active · {current.finished} finished · {current.stopped} stopped</small>}</div>
        <div className="button-row">
          <button className="button" disabled={!!problem || !parsed.success} onClick={() => setTool("preview")}>Preview path</button>
          {current?.revision && <><button className="button" onClick={() => setTool("runs")}>Enrollment history</button>
            <button className="button" onClick={() => setTool("results")}>View results</button></>}
        </div>
        {manager && current && <div className="button-row">
          {current.status === "active" && <button className="button" onClick={() => setEnrolling(true)}>Enroll contacts</button>}
          {current.revision && <button className="button" onClick={() => run({ action: "journey.pause", id: current.id, paused: current.status === "active" },
            current.status === "active" ? "Journey paused" : "Journey resumed")}>{current.status === "active" ? "Pause" : "Resume"}</button>}
          <button className="button primary" disabled={dirty || !!problem} onClick={() => run({ action: "journey.publish", id: current.id }, current.status === "paused" ? "Version published. Journey remains paused." : "Journey published and active")}>
            {current.revision ? "Publish new version" : "Publish and activate"}</button></div>}
      </footer>
    </section>
    {tool==="preview" && <JourneySimulation graph={graph} data={data} close={() => setTool(null)}/>}
    {tool==="runs" && current && <EnrollmentHistory journey={current} data={data} manager={manager} close={() => setTool(null)}/>}
    {tool==="results" && current && <CampaignResults entity="journey" id={current.id} name={current.name} manager={manager} close={() => setTool(null)}/>}
    {enrolling && current && <EnrollmentForm journey={current} data={data} close={() => setEnrolling(false)}/>}
  </>;
}
