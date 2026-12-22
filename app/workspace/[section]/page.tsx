import { Listings } from "@/components/listings";
import { redirect, notFound } from "next/navigation";
import { currentMember } from "@/lib/auth";
import { readWorkspace } from "@/lib/workspace";
import { WorkspaceShell } from "@/components/workspace-shell";
import { Contacts, Companies } from "@/components/records";
import { Today, Pipeline, Tasks } from "@/components/sales";
import { Campaigns } from "@/components/campaigns";
import { Settings } from "@/components/settings";
import { Leads } from "@/components/leads";
import { Reports } from "@/components/reports";
import { id } from "@/lib/domain";
import { sectionNames, type Section } from "@/lib/navigation";
import { z } from "zod";

export const dynamic = "force-dynamic";

export default async function WorkspacePage({ params, searchParams }: PageProps<"/workspace/[section]">) {
  const { section } = await params;
  if (!sectionNames.some((id) => id === section)) notFound();
  const member = await currentMember();
  if (!member) redirect("/sign-in");
  const query = await searchParams;
  const contact = id.safeParse(query.contact);
  const contactId = section === "contacts" && contact.success ? contact.data : undefined;
  const selected = section as Section;
  const deal = id.safeParse(query.deal);
  const lead = id.safeParse(query.lead);
  const listing = id.safeParse(query.listing);
  const event = id.safeParse(query.event);
  const from = z.iso.date().safeParse(query.from);
  const to = z.iso.date().safeParse(query.to);
  const owner = query.owner === "unassigned" ? "unassigned" : id.safeParse(query.owner).data ?? "";
  const cohort = (listing.success || event.success) && from.success && to.success && from.data <= to.data
    ? {from:from.data,to:to.data,owner} : undefined;
  const leadQuery = { leadId:lead.data,listingId:listing.data,eventId:event.data,showings:query.view === "showings",cohort };
  const data = await readWorkspace(selected, contactId);
  const content = {
    today: <Today data={data} member={member} />,
    leads: <Leads key={JSON.stringify(leadQuery)} data={data} member={member} query={leadQuery} />,
    contacts: <Contacts key={contactId ?? "all"} data={data} member={member} initialContact={contactId} />,
    listings: <Listings data={data} member={member} asOf={data.asOf}/>,
    companies: <Companies data={data} member={member}/>,
    pipeline: <Pipeline key={deal.success ? deal.data : "board"} data={data} member={member} initialDeal={deal.success ? deal.data : undefined} />,
    tasks: <Tasks data={data} member={member} />,
    campaigns: <Campaigns data={data} member={member} />,
    reports: <Reports data={data} member={member} />,
    settings: <Settings data={data} member={member} />,
  }[selected];
  return <WorkspaceShell key={section} member={member} section={selected} business={data.settings.name}
    mode={data.mode} reviewCount={data.reviewCount}>{content}</WorkspaceShell>;
}
