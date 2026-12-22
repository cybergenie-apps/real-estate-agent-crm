"use client";

import { useState } from "react";
import Link from "next/link";
import { calendarDays, localDay } from "@/lib/schedule";
import { salesReport } from "@/lib/sales-report";
import type { Member } from "@/lib/auth";
import type { Workspace } from "@/lib/workspace";
import { ExportLink, Empty, money, PageHeading, readDate } from "./ui";

export function Reports({ data, member }: { data: Workspace; member: Member }) {
  const zone = data.settings.timezone;
  const [from,setFrom] = useState(() => localDay(calendarDays(new Date(),-30,zone),zone));
  const [to,setTo] = useState(() => localDay(calendarDays(new Date(),30,zone),zone));
  const [owner,setOwner] = useState("");
  const valid = !!from && !!to && from <= to;
  const report = salesReport(data.deals,data.leads,data.stages,{from,to,owner,zone});
  const percent = (made:number,total:number) => total ? Math.round(made*100/total) + "%" : "—";
  return <>
    <PageHeading title="Reports" description="Track the current pipeline, deal outcomes, and which inquiry sources turn into deals."
      actions={member.role !== "staff" && <ExportLink entity="deals" label="Export deals"/>}/>
    <div className="panel report-filters">
      <label>From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)}/></label>
      <label>Through<input type="date" value={to} min={from} onChange={(event) => setTo(event.target.value)}/></label>
      <label>Owner<select value={owner} onChange={(event) => setOwner(event.target.value)}><option value="">All owners</option>
        <option value="unassigned">Unassigned</option>{data.members.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
    </div>
    {!valid && <p className="form-error" role="alert">Choose a valid date range.</p>}
    {valid && <>
      <div className="metrics">
        <article className="panel metric"><p>Current open pipeline</p><strong>{money(report.openValue)}</strong><small>{report.open} open deals · all dates</small></article>
        <article className="panel metric"><p>Won value</p><strong>{money(report.wonValue)}</strong><small>{report.won} won · recorded close dates</small></article>
        <article className="panel metric"><p>Win rate</p><strong>{percent(report.won,report.won+report.lost)}</strong><small>{report.won} won · {report.lost} lost</small></article>
      </div>
      {report.undated > 0 && <p className="notice report-notice">{report.undated} older closed deal(s) have no recorded close date and are excluded from date-based totals.</p>}
      <div className="dashboard-grid">
        <section className="panel dashboard-panel"><header><div><h2>Inquiry conversion by source</h2><p>Inquiries created during the selected period and their current outcome.</p></div></header>
          {report.sources.length ? <div className="table-scroll"><table><thead><tr><th>Source</th><th>Inquiries</th><th>Converted</th><th>Rate</th></tr></thead>
            <tbody>{report.sources.map((row) => <tr key={row.source}><td>{row.source}</td><td>{row.leads}</td><td>{row.converted}</td><td>{percent(row.converted,row.leads)}</td></tr>)}</tbody></table></div> : <Empty>No dated inquiries for this view.</Empty>}
        </section>
        <section className="panel dashboard-panel"><header><div><h2>Open deal forecast</h2><p>Expected close dates, with value weighted by each stage’s probability.</p></div></header>
          {report.forecast.length ? <div className="table-scroll"><table><thead><tr><th>Close month</th><th>Open value</th><th>Weighted value</th></tr></thead>
            <tbody>{report.forecast.map((row) => <tr key={row.month}><td>{row.month}</td><td>{money(row.value)}</td><td>{money(Math.round(row.weighted))}</td></tr>)}</tbody></table></div> : <Empty>No open deals with expected close dates in this range.</Empty>}
        </section>
      </div>
      <section className="panel dashboard-panel recent-panel"><header><div><h2>Conversion by listing and open house</h2>
        <p>Listing totals include open-house visits. Event rows show visits for that open house. Earlier records may lack property verification evidence.</p></div></header>
        {report.cohorts.length ? <div className="table-scroll"><table><thead><tr><th>Listing</th><th>Group</th><th>Inquiries</th><th>Converted</th><th>Rate</th></tr></thead>
          <tbody>{report.cohorts.map((row) => {
            const listing = data.listings.find((item) => item.id === row.listingId);
            const event = data.openHouses.find((item) => item.id === row.eventId);
            const query = new URLSearchParams({[row.eventId ? "event" : "listing"]:row.eventId ?? row.listingId,from,to,owner}).toString();
            return <tr key={query}><td><Link href={"/workspace/leads?" + query}>{listing?.title ?? "Listing"}</Link></td>
              <td>{event ? "Open house · " + readDate(event.starts_at,zone,true) : "All listing inquiries"}</td>
              <td>{row.leads}</td><td>{row.converted}</td><td>{percent(row.converted,row.leads)}</td></tr>;
          })}</tbody></table></div> : <Empty>No listing inquiries in this view.</Empty>}
      </section>
      <section className="panel dashboard-panel recent-panel"><header><div><h2>Loss reasons</h2><p>Reasons recorded for deals closed as lost during this period.</p></div></header>
        {report.reasons.length ? <div className="table-scroll"><table><thead><tr><th>Reason</th><th>Deals</th></tr></thead>
          <tbody>{report.reasons.map(([reason,count]) => <tr key={reason}><td>{reason}</td><td>{count}</td></tr>)}</tbody></table></div> : <Empty>No recorded losses in this range.</Empty>}
      </section>
    </>}
  </>;
}
