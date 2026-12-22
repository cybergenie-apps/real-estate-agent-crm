import { z } from "zod";
import { entityType, fieldType, fieldKey, fieldValues, fieldValue } from "./fields";

export const id = z.uuid();
export const name = z.string().trim().min(1).max(120);
export const email = z.string().trim().max(254).toLowerCase().pipe(z.email());
export const text = z.string().trim().max(8_000);
const subject = z.string().trim().min(1).max(200).regex(/^[^\r\n]+$/);
const date = z.iso.date();
const instant = z.iso.datetime({ offset: true });
export const pipelineKind = z.enum(["buyer","seller"]);
export type PipelineKind = z.infer<typeof pipelineKind>;
export const propertyScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("listing"), id }),
  z.object({ kind: z.literal("open-house"), id }),
]);
export type PropertyScope = z.infer<typeof propertyScope>;
export const visitorRole = z.enum(["buyer","seller","neighbor","other"]);
export type VisitorRole = z.infer<typeof visitorRole>;
export const contactStatus = z.enum(["lead", "active", "customer", "archived"]);
export const tags = z.array(z.string().trim().toLowerCase().min(1).max(50)).max(30).transform((input) => [...new Set(input)]);
export const segmentFilter = z.object({ tags, status: contactStatus.nullable(), excludeTags: tags.optional(),
  ownerId: id.nullable().optional(), source: z.string().trim().max(120).optional(),
  customEquals: z.object({ key: fieldKey, value: fieldValue }).optional(),
});
export type SegmentFilter = z.infer<typeof segmentFilter>;
export type Contact = {
  id: string; name: string; email: string; phone: string; company_id: string | null;
  status: z.infer<typeof contactStatus>; tags: string[]; opted_in: boolean; created_at: Date;
  owner_id: string | null; source: string; custom: z.infer<typeof fieldValues>; merged_into_id: string | null;
};
export const contactInput = z.object({
  id: id.optional(), name, email: z.union([email,z.literal("")]), phone: z.string().trim().max(60), companyId: id.nullable(),
  status: contactStatus, tags, ownerId: id.nullable().optional(), source: z.string().trim().max(120).optional(), custom: fieldValues.optional(),
}).refine((value) => value.email !== "" || value.phone !== "", { message: "Enter an email address or phone number." });

const eventKind = z.enum(["consent.confirmed", "tag.added", "deal.stage", "email.clicked"]);
const delay = z.number().int().min(1).max(365);
const nodeKey = z.string().regex(/^[a-z0-9-]{1,48}$/);
export const condition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tag"), value: z.string().trim().toLowerCase().min(1).max(50) }),
  z.object({ kind: z.literal("stage"), value: id }),
]);
export const trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }),
  z.object({ kind: z.literal("segment"), value: id }),
  z.object({ kind: z.literal("consent.confirmed") }),
  z.object({ kind: z.literal("property.received") }),
  z.object({ kind: z.literal("tag.added"), value: z.string().trim().toLowerCase().min(1).max(50) }),
  z.object({ kind: z.literal("deal.stage"), value: id }),
]);
const step = z.discriminatedUnion("kind", [
  z.object({ id: nodeKey, kind: z.literal("start"), next: nodeKey }),
  z.object({ id: nodeKey, kind: z.literal("email"), templateId: z.union([id, z.literal("")]), next: nodeKey }),
  z.object({ id: nodeKey, kind: z.literal("delay"), days: delay, next: nodeKey }),
  z.object({ id: nodeKey, kind: z.literal("task"), title: name, ownerId: id.nullable(), days: z.number().int().min(0).max(365), next: nodeKey }),
  z.object({ id: nodeKey, kind: z.literal("if"), condition, yes: nodeKey, no: nodeKey }),
  z.object({ id: nodeKey, kind: z.literal("wait"), event: eventKind, days: delay, yes: nodeKey, no: nodeKey }),
  z.object({ id: nodeKey, kind: z.literal("end") }),
]);
export const graphSchema = z.object({ trigger, nodes: z.array(step).min(2).max(40), exit: condition.nullable().optional(), property: propertyScope.nullable().optional() });
export type Condition = z.infer<typeof condition>;
export type Graph = z.infer<typeof graphSchema>;
export type Step = z.infer<typeof step>;
export type Trigger = z.infer<typeof trigger>;
export type TemplateContent = { subject: string; html: string };
export type PublishedGraph = Graph & {
  templates: Record<string, TemplateContent & { versionId: string }>;
  segment?: SegmentFilter;
  propertyContext?: import("./properties").PropertyContext;
};
export const firstGraph: Graph = {
  trigger: { kind: "manual" },
  nodes: [{ id: "start", kind: "start", next: "end" }, { id: "end", kind: "end" }],
};

export const targets = (node: Step): string[] => "next" in node ? [node.next] : "yes" in node ? [node.yes, node.no] : [];

export function graphProblem(graph: Graph) {
  if (graph.trigger.kind === "property.received" && !graph.property) {
    return "Choose the listing or open house that should trigger enrollment.";
  }
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const starts = graph.nodes.filter((node) => node.kind === "start");
  if (starts.length !== 1 || byId.size !== graph.nodes.length) return "Use one Start and unique step IDs.";
  const visited = new Set<string>();
  const path = new Set<string>();
  function visit(key: string): string | undefined {
    const node = byId.get(key);
    if (!node) return "Connect every path to an existing step.";
    if (path.has(key)) return "A journey cannot loop back to an earlier step.";
    if (visited.has(key)) return;
    if (node.kind === "email" && !node.templateId) return "Select a template for every Send email step.";
    path.add(key);
    for (const target of targets(node)) {
      const problem = visit(target);
      if (problem) return problem;
    }
    path.delete(key);
    visited.add(key);
  }
  return visit(starts[0].id) ?? (visited.size !== byId.size ? "Connect every step to Start." : undefined);
}

export type SegmentContact = Pick<Contact, "tags" | "status"> & Partial<Pick<Contact, "owner_id" | "source" | "custom">>;
export function matchesSegment(contact: SegmentContact, filter: SegmentFilter) {
  return contact.status !== "archived" && (!filter.status || contact.status === filter.status)
    && filter.tags.every((tag) => contact.tags.includes(tag))
    && !(filter.excludeTags ?? []).some((tag) => contact.tags.includes(tag))
    && (filter.ownerId === undefined || contact.owner_id === filter.ownerId)
    && (!filter.source || contact.source?.toLowerCase() === filter.source.toLowerCase())
    && (!filter.customEquals || (contact.custom?.[filter.customEquals.key] ?? null) === filter.customEquals.value);
}

export const settingsInput = z.object({
  name, mailingAddress: z.string().trim().max(500), timeZone: z.string().trim().max(100),
  start: z.number().int().min(0).max(1439), end: z.number().int().min(1).max(1440),
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
}).refine((value) => value.start < value.end, { message: "The end time must follow the start time." })
  .refine((value) => {
    try { new Intl.DateTimeFormat("en", { timeZone: value.timeZone }).format(); return true; }
    catch { return false; }
  }, { message: "Enter a valid IANA time zone." });

export const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("contact.save"), contact: contactInput }),
  z.object({ action: z.literal("contact.note"), id, note: text.min(1) }),
  z.object({ action: z.literal("contact.activity"), id, kind: z.enum(["call","meeting","email"]), title: name, note: text }),
  z.object({ action: z.literal("contact.email"), id, recipient:email, subject, body:text.min(1), intentId:id,
    context:z.object({ kind:z.enum(["inquiry","deal"]), id }) }),
  z.object({ action: z.literal("contact.merge"), sourceId: id, targetId: id }),
  z.object({ action: z.literal("contact.bulk"), ids: z.array(id).min(1).max(1000),
    change: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("owner"), ownerId: id.nullable() }),
      z.object({ kind: z.literal("tags"), tags: tags.refine((list) => list.length > 0) }),
    ]) }),
  z.object({ action: z.literal("lead.create"), contactId: id, ownerId: id.nullable(), source: name, message: text.min(1), listingId: id.nullable().optional() }),
  z.object({ action: z.literal("lead.update"), id, ownerId: id.nullable(), state: z.enum(["new","working","closed"]), note: text.max(500) }),
  z.object({ action: z.literal("lead.verifyProperty"), id, evidence: z.string().trim().min(1).max(500) }),
  z.object({ action: z.literal("lead.convert"), id, title: name, stageId: id, amountCents: z.number().int().nonnegative().max(1_000_000_000_000) }),
  z.object({ action: z.literal("listing.save"), id: id.optional(), title: name, address: z.string().trim().min(1).max(300), ownerId: id.nullable(), published: z.boolean() }),
  z.object({ action: z.literal("openHouse.save"), id: id.optional(), listingId: id, startsAt: instant, endsAt: instant, published: z.boolean() }),
  z.object({ action: z.literal("showing.save"), id, status: z.enum(["requested","confirmed","completed","cancelled"]), when: instant.nullable() }),
  z.object({ action: z.literal("permission.preview"), csv: z.string().max(500_000) }),
  z.object({ action: z.literal("permission.import"), csv: z.string().max(500_000), previewToken: z.string().max(4096), verified: z.literal(true) }),
  z.object({ action: z.literal("field.save"), entity: entityType, key: fieldKey, label: name, kind: fieldType,
    choices: z.array(z.string().trim().min(1).max(85)).max(30), active: z.boolean() }),
  z.object({ action: z.literal("contact.consent"), id, optedIn: z.boolean(), source: text.min(2).max(500), effectiveOn: date }),
  z.object({ action: z.literal("company.save"), id: id.optional(), name, website: z.union([z.url({ protocol: /^https?$/ }), z.literal("")]), notes: text, custom: fieldValues.optional() }),
  z.object({ action: z.literal("stage.save"), id: id.optional(), name, position: z.number().int().min(0).max(1000), pipeline: pipelineKind.optional(), outcome: z.enum(["open","won","lost"]), probability: z.number().int().min(0).max(100).optional() }),
  z.object({ action: z.literal("deal.save"), id: id.optional(), title: name, contactId: id, stageId: id,
    amountCents: z.number().int().nonnegative().max(1_000_000_000_000), ownerId: id.nullable(), closeOn: date.nullable(), notes: text, lossReason: text.max(500).optional(), custom: fieldValues.optional(), listingId: id.nullable().optional() }),
  z.object({ action: z.literal("deal.stage"), id, stageId: id }),
  z.object({ action: z.literal("task.save"), id: id.optional(), title: name, contactId: id.nullable(), dealId: id.nullable(),
    ownerId: id.nullable(), dueOn: date.nullable(), kind: z.enum(["task","call","meeting","email"]).optional() }),
  z.object({ action: z.literal("task.done"), id, done: z.boolean() }),
  z.object({ action: z.literal("segment.save"), id: id.optional(), name, filter: segmentFilter }),
  z.object({ action: z.literal("csv.preview"), csv: z.string().max(500_000), mapping: z.record(z.string(), z.number().int().min(-1).max(99)).optional() }),
  z.object({ action: z.literal("csv.import"), csv: z.string().max(500_000), mapping: z.record(z.string(), z.number().int().min(-1).max(99)) }),
  z.object({ action: z.literal("template.save"), id: id.optional(), name, subject, html: z.string().max(45_000) }),
  z.object({ action: z.literal("template.preview"), id, contactId: id, property: propertyScope.nullable().optional() }),
  z.object({ action: z.literal("template.test"), id, contactId: id, recipient: email, property: propertyScope.nullable().optional() }),
  z.object({ action: z.literal("journey.save"), id: id.optional(), name, graph: graphSchema }),
  z.object({ action: z.literal("journey.publish"), id }),
  z.object({ action: z.literal("journey.pause"), id, paused: z.boolean() }),
  z.object({ action: z.literal("journey.enroll"), id, contactIds: z.array(id).min(1).max(1000) }),
  z.object({ action: z.literal("journey.simulate"), id: id.optional(), graph: graphSchema, contactId: id,
    waitResult: z.enum(["timeout","event"]) }),
  z.object({ action: z.literal("journey.runs"), id, search: z.string().trim().max(200).optional() }),
  z.object({ action: z.literal("journey.runLog"), id }),
  z.object({ action: z.literal("journey.runControl"), id, operation: z.enum(["pause","resume","stop"]) }),
  z.object({ action: z.literal("campaign.report"), entity: z.enum(["journey","broadcast"]), id, search: z.string().trim().max(200).optional(), page: z.number().int().min(1).max(10000).optional() }),
  z.object({ action: z.literal("campaign.duplicate"), entity: z.enum(["journey","broadcast","template"]), id }),
  z.object({ action: z.literal("broadcast.save"), id: id.optional(), name, segmentId: id, templateId: id, property: propertyScope.nullable().optional() }),
  z.object({ action: z.literal("broadcast.preview"), id, scheduledAt: z.iso.datetime({ offset: true }).nullable() }),
  z.object({ action: z.literal("broadcast.approve"), id, scheduledAt: z.iso.datetime({ offset: true }).nullable(), previewToken: z.string().max(4096) }),
  z.object({ action: z.literal("broadcast.cancel"), id }),
  z.object({ action: z.literal("inbound.review"), id, stop: z.boolean() }),
  z.object({ action: z.literal("inbound.reply"), id, body: text.min(1), intentId: id.optional() }),
  z.object({ action: z.literal("outbox.resolve"), id, providerId: z.uuid().nullable() }),
  z.object({ action: z.literal("outbox.reviews"), search:z.string().trim().max(200).optional(),page:z.number().int().min(1).optional() }),
  z.object({ action: z.literal("settings.save"), settings: settingsInput }),
  z.object({ action: z.literal("member.save"), id, name, role: z.enum(["manager", "staff"]), active: z.boolean() }),
  z.object({ action: z.literal("demo.tick") }),
  z.object({ action: z.literal("demo.reply"), id }),
]);
export type Action = z.infer<typeof action>;
