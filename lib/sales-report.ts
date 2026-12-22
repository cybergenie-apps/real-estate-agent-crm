import { localDay } from "./schedule";
import type { Deal, Lead, Stage } from "./workspace";

type Count = { leads:number; converted:number };
type Cohort = Count & { listingId:string; eventId:string|null };

export function inReportPeriod(value:string|null, filter:{from:string;to:string;zone:string}) {
  if (!value) return false;
  const day = localDay(new Date(value),filter.zone);
  return filter.from <= day && day <= filter.to;
}

export function salesReport(deals: Deal[], leads: Lead[], stages: Stage[],
  filter: { from:string; to:string; owner:string; zone:string }) {
  const byStage = new Map(stages.map((stage) => [stage.id,stage]));
  const owner = (value: string | null) => !filter.owner || (value ?? "unassigned") === filter.owner;
  const inside = (value: string | null) => inReportPeriod(value,filter);
  const open = deals.filter((item) => owner(item.owner_id) && byStage.get(item.stage_id)?.outcome === "open");
  const closing = deals.filter((item) => owner(item.owner_id) && inside(item.closed_at));
  const won = closing.filter((item) => byStage.get(item.stage_id)?.outcome === "won");
  const lost = closing.filter((item) => byStage.get(item.stage_id)?.outcome === "lost");
  const reasons = new Map<string,number>();
  for (const item of lost) {
    const reason = item.loss_reason || "Unspecified";
    reasons.set(reason,(reasons.get(reason) ?? 0)+1);
  }
  const sources = new Map<string,{source:string; leads:number; converted:number}>();
  const cohorts = new Map<string,Cohort>();
  function countCohort(listingId:string,eventId:string|null,converted:boolean) {
    const key = eventId ?? listingId;
    const row = cohorts.get(key) ?? {listingId,eventId,leads:0,converted:0};
    row.leads++;
    if (converted) row.converted++;
    cohorts.set(key,row);
  }
  for (const lead of leads.filter((item) => owner(item.owner_id) && inside(item.created_at))) {
    const key = lead.source.toLowerCase();
    const row = sources.get(key) ?? { source:lead.source, leads:0, converted:0 };
    row.leads++;
    if (lead.state === "converted") row.converted++;
    sources.set(key,row);
    if (lead.listing_id) {
      countCohort(lead.listing_id,null,lead.state === "converted");
      if (lead.open_house_id) countCohort(lead.listing_id,lead.open_house_id,lead.state === "converted");
    }
  }
  const forecast = new Map<string,{month:string; value:number; weighted:number}>();
  for (const deal of open) {
    if (!deal.close_on || deal.close_on < filter.from || deal.close_on > filter.to) continue;
    const month = deal.close_on.slice(0,7);
    const data = forecast.get(month) ?? {month,value:0,weighted:0};
    data.value += deal.amount_cents;
    data.weighted += deal.amount_cents * (byStage.get(deal.stage_id)?.probability ?? 0) / 100;
    forecast.set(month,data);
  }
  return {
    open:open.length, openValue:open.reduce((sum,deal) => sum+deal.amount_cents,0),
    won:won.length,lost:lost.length,wonValue:won.reduce((sum,deal) => sum+deal.amount_cents,0),
    undated:deals.filter((deal) => owner(deal.owner_id) && !deal.closed_at && ["won","lost"].includes(byStage.get(deal.stage_id)?.outcome ?? "")).length,
    reasons:[...reasons.entries()].sort((a,b) => b[1]-a[1]),
    sources:[...sources.values()].sort((a,b) => b.leads-a.leads),
    cohorts:[...cohorts.values()],
    forecast:[...forecast.values()].sort((a,b) => a.month.localeCompare(b.month)),
  };
}
