import { matchesProperty, propertyContext } from "./properties";
import { needsProperty } from "./content";
import { requireManager, type Member } from "./auth";
import { UserError } from "./config";
import { contactById, settings, stopEnrollments } from "./crm";
import type { Tx } from "./db";
import { graphProblem, matchesSegment, type Action, type Graph, type SegmentFilter, type TemplateContent } from "./domain";
import { mergeTemplate } from "./content";
import { conditionMatches } from "./journey-conditions";
import { calendarDays, localDay, nextWindow } from "./schedule";

export async function journal(sql: Tx, enrollmentId: string, nodeId: string, event: string, detail = "",
  nextAt: Date | null = null, actorId: string | null = null) {
  await sql`insert into crm.journey_log (enrollment_id,node_id,event,detail,next_at,actor_id)
    values (${enrollmentId},${nodeId},${event},${detail},${nextAt},${actorId})`;
}
export type Simulation = { eligible: boolean; trigger: string; notes: string[]; steps: {
  id: string; action: string; detail: string; at: Date;
}[] };

export async function simulateJourney(sql: Tx, graph: Graph, contactId: string, now: Date, waitResult: "timeout"|"event"): Promise<Simulation> {
  const problem = graphProblem(graph);
  if (problem) throw new UserError(problem);
  const contact = await contactById(sql, contactId);
  const config = await settings(sql);
  const property = graph.property ? await propertyContext(sql,graph.property,config.timezone) : undefined;
  const [suppressed] = contact.email ? await sql`select 1 from crm.suppression where email = ${contact.email}` : [];
  const notes = [];
  if (!contact.email) notes.push("This contact has no email address.");
  if (!contact.opted_in) notes.push("This contact has no marketing permission.");
  if (contact.status === "archived" || suppressed) notes.push("This contact is archived or suppressed.");
  let trigger = "Starts after the configured CRM trigger, or after a manager enrolls this contact.";
  if (graph.trigger.kind === "segment") {
    const [segment] = await sql<{ filter: SegmentFilter }[]>`select filter from crm.segments where id=${graph.trigger.value}`;
    trigger = segment && matchesSegment(contact,segment.filter)
      ? "Currently matches the saved segment. Automatic entry requires a new eligible match."
      : "This contact does not currently match the saved segment.";
  }
  const matchesCapture = !graph.property || await matchesProperty(sql,contact.id,graph.property);
  if (!matchesCapture) notes.push("This contact has no verified association with the selected property.");
  if (graph.property && graph.trigger.kind !== "manual" && matchesCapture && !await matchesProperty(sql,contact.id,graph.property,{})) {
    trigger += " Automatic property entry requires email-confirmed evidence.";
  }
  const eligible = matchesCapture && notes.length === 0;
  const steps: Simulation["steps"] = [];
  if (graph.exit && await conditionMatches(sql,contact,graph.exit)) {
    steps.push({ id: "exit", action: "Exit before sending", detail: "The contact already meets the exit goal.", at: now });
    return { eligible, trigger, notes, steps };
  }
  let key = graph.nodes.find((node) => node.kind === "start")!.id;
  let at = now;
  let lastSend: string | null = null;
  for (let count = 0; count < graph.nodes.length; count++) {
    const node = graph.nodes.find((step) => step.id === key)!;
    if (node.kind === "end") {
      steps.push({ id:key, action:"End", detail:"Journey complete.", at });
      break;
    }
    if (node.kind === "if") {
      const yes = await conditionMatches(sql,contact,node.condition);
      steps.push({ id:key, action:"Branch", detail:yes ? "Yes path" : "No path", at });
      key = yes ? node.yes : node.no;
      continue;
    }
    if (node.kind === "wait") {
      if (waitResult === "timeout") at = calendarDays(at,node.days,config.timezone);
      steps.push({ id:key, action:"Wait for event", detail:waitResult === "event" ? "Assume the event arrives." : "Take the timeout path.", at });
      key = waitResult === "event" ? node.yes : node.no;
      continue;
    }
    if (node.kind === "start") steps.push({ id:key,action:"Start",detail:"Hypothetical enrollment.",at });
    if (node.kind === "email") {
      const [template] = await sql<TemplateContent[]>`select subject,html from crm.templates where id = ${node.templateId}`;
      if (!template) throw new UserError("Choose a saved template for each email step.");
      at = nextWindow(at,config);
      if (lastSend === localDay(at,config.timezone)) at = nextWindow(at,config,true);
      lastSend = localDay(at,config.timezone);
      if (needsProperty(template,property)) throw new UserError("Choose the listing or open house used by this email.");
      steps.push({ id:key, action:"Send email", detail:mergeTemplate(template,contact,config.name,property).subject, at });
    }
    if (node.kind === "delay") {
      at = calendarDays(at,node.days,config.timezone);
      steps.push({ id:key, action:"Delay", detail:"Wait " + node.days + " calendar day(s).", at });
    }
    if (node.kind === "task") steps.push({ id:key, action:"Create task", detail:node.title + " · Due " +
      localDay(calendarDays(at,node.days,config.timezone),config.timezone), at });
    key = node.next;
  }
  notes.push("Preview estimates use contact data and the sending window. Queue capacity and future events can change timing.");
  return { eligible, trigger, notes, steps };
}

export type RunView = {
  id: string; name: string; email: string; status: "active"|"finished"|"stopped"; paused_at: string | null;
  reason: string | null; due_at: string; waiting_since: string | null; step: string; revision: number;
  message_state: string | null; message_next: string | null; reply_hold: boolean;
};
export type RunEntry = { id: string; node_id: string; event: string; detail: string; next_at: string | null; happened_at: string; actor: string | null };

type RunAction = Extract<Action,{ action:"journey.simulate"|"journey.runs"|"journey.runLog"|"journey.runControl" }>;
export async function runAction(sql: Tx, member: Member, input: RunAction, now: Date) {
  if (input.action === "journey.simulate") return simulateJourney(sql,input.graph,input.contactId,now,input.waitResult);
  if (input.action === "journey.runs") {
    const search = (input.search ?? "").toLowerCase();
    const rows = await sql<RunView[]>`select e.id,c.name,c.email,e.status,e.paused_at,e.reason,e.due_at,e.waiting_since,v.revision,
      coalesce((select n->>'kind' from jsonb_array_elements(v.graph->'nodes') n where n->>'id'=e.node_id limit 1),e.node_id) as step,
      current.state as message_state,current.next_at as message_next,
      exists (select 1 from crm.outbox o join crm.inbound i on i.outbound_id=o.id
        where o.enrollment_id=e.id and i.state in ('pending','review')) as reply_hold
      from crm.enrollments e join crm.contacts c on c.id=e.contact_id join crm.journey_versions v on v.id=e.version_id
      left join crm.outbox current on current.enrollment_id=e.id and current.node_id=e.node_id
      where e.journey_id=${input.id} and strpos(lower(c.name || ' ' || c.email),${search}) > 0
      order by e.created_at desc,e.id desc limit 101`;
    return { rows:rows.slice(0,100), more:rows.length > 100 };
  }
  if (input.action === "journey.runLog") {
    const rows = await sql<RunEntry[]>`select l.id::text,l.node_id,l.event,l.detail,l.next_at,l.happened_at,m.name as actor
      from crm.journey_log l left join crm.members m on m.id=l.actor_id
      where l.enrollment_id=${input.id} order by l.id desc`;
    return { rows };
  }
  requireManager(member);
  const [run] = await sql`select id,node_id,paused_at from crm.enrollments where id=${input.id} and status='active'`;
  if (!run) throw new UserError("This enrollment is finished or stopped.");
  if (input.operation === "stop") {
    await stopEnrollments(sql,{enrollmentId:input.id},"Stopped by staff.",member.id);
  } else if ((input.operation === "pause") !== !!run.paused_at) {
    await sql`update crm.enrollments set paused_at=${input.operation === "pause" ? now : null} where id=${input.id}`;
    await journal(sql,input.id,run.node_id,input.operation === "pause" ? "paused" : "resumed","Staff action",null,member.id);
  }
  return {};
}
