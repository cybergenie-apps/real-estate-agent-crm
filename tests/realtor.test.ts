import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import type { Member } from "../lib/auth";
import { campaignAction } from "../lib/campaigns";
import { campaignOutcomes, campaignReport } from "../lib/campaign-report";
import { demoMode } from "../lib/config";
import { makeToken, plainMail, readToken } from "../lib/content";
import { crmAction } from "../lib/crm";
import { database, lockWorkspace, transaction } from "../lib/db";
import type { Action, Graph } from "../lib/domain";
import { observeQuota, quotaDay } from "../lib/email-capacity";
import { submitInquiry, updatePreference } from "../lib/intake";
import { planWork, runWorker } from "../lib/journey-worker";
import { claimMessage, deliver, enqueue, finishMessage } from "../lib/outbox";
import { handleResendEvent } from "../lib/resend-events";
import { POST as publicIntake } from "../app/api/intake/route";

loadEnvFile(".env.local");
assert.ok(demoMode(),"Use the isolated synthetic workspace.");
const db = database();
const [owner] = await db<Member[]>`select id,name,role from crm.members where role='owner'`;
const [staff] = await db<Member[]>`select id,name,role from crm.members where role='staff'`;
const [manager] = await db<Member[]>`select id,name,role from crm.members where role='manager'`;
const [buyer] = await db<{id:string}[]>`select id from crm.stages where pipeline='buyer' and outcome='open' order by position limit 1`;
const [seller] = await db<{id:string}[]>`select id from crm.stages where pipeline='seller' and outcome='open' order by position limit 1`;
const [won] = await db<{id:string}[]>`select id from crm.stages where pipeline='buyer' and outcome='won' limit 1`;
const suffix = randomUUID().slice(0,8);
const now = new Date();
function invoke(input: Action, when = now, actor = owner) {
  return transaction(async (sql) => {
    await lockWorkspace(sql);
    return await crmAction(sql,actor,input) ?? campaignAction(sql,actor,input,when);
  });
}
const getId = (result: unknown) => (result as {id:string}).id;
const address = (name: string) => name + "-" + suffix + "@crm.test";
const proofDate = new Date(now.getTime()-2*86400_000).toISOString().slice(0,10);

try {
  const listing = getId(await invoke({action:"listing.save",title:"Bayside home",address:"92 Demo Lane, Example City",
    ownerId:staff.id,published:true}));
  const future = new Date(now.getTime()+86400_000);
  const event = getId(await invoke({action:"openHouse.save",listingId:listing,published:true,startsAt:now.toISOString(),endsAt:future.toISOString()}));
  const [{slug}] = await db`select slug from crm.open_houses where id=${event}`;
  const [{slug: listingSlug}] = await db`select slug from crm.listings where id=${listing}`;
  const visitor = address("guest");
  const input = {name:"One Guest",message:"Open house",email:visitor,phone:"",optIn:false,receipt:true,propertySlug:slug};
  await submitInquiry({...input,visitorRole:"buyer",hasAgent:false,submissionId:randomUUID()},null,now);
  await submitInquiry({...input,visitorRole:"seller",hasAgent:true,submissionId:randomUUID()},null,now);
  const [visit] = await db`select id,contact_id,task_id,owner_id,visitor_role,visitor_has_agent from crm.inquiries where open_house_id=${event}`;
  const [totals] = await db`select
     (select count(*)::int from crm.inquiries where open_house_id=${event}) as visits,
     (select count(*)::int from crm.tasks where contact_id=${visit.contact_id}) as tasks,
     (select count(*)::int from crm.outbox where recipient=${visitor} and kind='receipt') as receipts,
     (select opted_in from crm.contacts where id=${visit.contact_id}) as opted_in`;
  assert.deepEqual(totals,{visits:1,tasks:1,receipts:1,opted_in:false});
  assert.equal(visit.owner_id,staff.id);
  assert.equal(visit.visitor_role,"buyer");
  assert.equal(visit.visitor_has_agent,false);
  assert.equal((await db`select owner_id from crm.contacts where id=${visit.contact_id}`)[0].owner_id,staff.id);
  async function mailToken(email: string, kind: "receipt"|"confirmation") {
    const [{body}] = await db`select payload->>'text' as body from crm.outbox where kind=${kind} and recipient=${email} order by created_at desc,id limit 1`;
    const token = /\/confirm\/([\w.-]+)/.exec(String(body))?.[1];
    assert.ok(token);
    return token;
  }
  const receiptProof = await mailToken(visitor,"receipt");
  await assert.rejects(updatePreference(receiptProof,"confirm"),/invalid or expired/);
  await updatePreference(receiptProof,"property");
  assert.deepEqual((await db`select i.property_evidence,c.opted_in from crm.inquiries i join crm.contacts c on c.id=i.contact_id where i.id=${visit.id}`)[0],
    {property_evidence:"email",opted_in:false});
  assert.equal((await db`select count(*)::int as total from crm.events where kind='property.received' and contact_id=${visit.contact_id}`)[0].total,0);
  const [primary] = await db`insert into crm.contacts (name,email) values ('Primary fixture',${address("primary")}) returning id`;
  await db`insert into crm.contacts (name,email,opted_in,status,merged_into_id) values
    ('Permitted fixture',${address("permitted")},true,'lead',null),
    ('Archived fixture',${address("archived")},false,'archived',null),
    ('Merged fixture',${address("merged")},false,'archived',${primary.id})`;
  await db`insert into crm.contacts (name,email) values ('Suppressed fixture',${address("suppressed")})`;
  await db`insert into crm.suppression (email,reason) values (${address("suppressed")},'Synthetic suppression')`;
  const anonymous = async (email: string, submissionId = randomUUID()) => {
    const origin = process.env.APP_URL!;
    const response = await publicIntake(new Request(origin + "/api/intake", {
      method:"POST", headers:{Origin:origin,"Content-Type":"application/json"},
      body:JSON.stringify({...input,email,submissionId,optIn:true,receipt:true}),
    }));
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{ok:true});
  };
  const submission = randomUUID();
  await anonymous(address("fresh"),submission);
  await anonymous(address("fresh"),submission);
  for (const email of [visitor,address("permitted"),address("archived"),address("merged"),address("suppressed")]) await anonymous(email);
  const originalMode = process.env.EMAIL_MODE;
  try {
    process.env.EMAIL_MODE = "disabled";
    await anonymous(address("disabled"));
  } finally { process.env.EMAIL_MODE = originalMode; }
  assert.equal((await db`select count(*)::int as total from crm.inquiries where submission_id=${submission}`)[0].total,1);
  await submitInquiry({...input,receipt:false,propertySlug:listingSlug,preferredAt:future.toISOString(),submissionId:randomUUID()},null,now);
  const [showing] = await db`select id from crm.inquiries where contact_id=${visit.contact_id} and showing_status='requested'`;
  await invoke({action:"showing.save",id:showing.id,status:"confirmed",when:future.toISOString()});
  const [confirmed] = await db`select showing_status from crm.inquiries where id=${showing.id}`;
  assert.equal(confirmed.showing_status,"confirmed");
  const buyerDeal = getId(await invoke({action:"lead.convert",id:visit.id,title:"Buyer deal",stageId:buyer.id,amountCents:80000}));
  const sellerDeal = getId(await invoke({action:"deal.save",title:"Seller deal",contactId:visit.contact_id,stageId:seller.id,
    ownerId:staff.id,amountCents:120000,closeOn:null,notes:""}));
  const [handoff] = await db`select d.listing_id,t.deal_id from crm.deals d join crm.tasks t on t.id=${visit.task_id} where d.id=${buyerDeal}`;
  assert.deepEqual(handoff,{listing_id:listing,deal_id:buyerDeal});
  await assert.rejects(invoke({action:"deal.stage",id:sellerDeal,stageId:buyer.id}),/this deal’s pipeline/);
  await invoke({action:"deal.stage",id:buyerDeal,stageId:won.id});
  const [person] = await db`select tags from crm.contacts where id=${visit.contact_id}`;
  assert.ok(person.tags.includes("past-client"));
  console.log("Verified listing capture, one visit and receipt, showing confirmation, two deal pipelines, and the past-client handoff.");

  const direct = {action:"contact.email",id:visit.contact_id,recipient:visitor,subject:"About your showing",
    body:"Tuesday is open for a tour.",intentId:randomUUID(),context:{kind:"inquiry",id:showing.id}} as const;
  const queued = await Promise.all([invoke(direct,now,staff),invoke(direct,now,staff)]);
  assert.equal(getId(queued[0]),getId(queued[1]));
  assert.deepEqual((await db`select kind,recipient,queued_by, inquiry_id,deal_id from crm.outbox where id=${getId(queued[0])}`)[0],
    {kind:"direct",recipient:visitor,queued_by:staff.id,inquiry_id:showing.id,deal_id:null});
  await assert.rejects(invoke({...direct,body:"Different body"},now,staff),/different details/);
  await assert.rejects(invoke({...direct,intentId:randomUUID(),recipient:address("stale")},now,staff),/address changed/);
  await assert.rejects(invoke({...direct,intentId:randomUUID(),context:{kind:"deal",id:buyerDeal}},now,staff),/open inquiry or active deal/);
  assert.equal((await db`select opted_in from crm.contacts where id=${visit.contact_id}`)[0].opted_in,false);
  console.log("Verified staff can queue one contextual email, idempotent retries, stale address protection, and unchanged marketing eligibility.");

  const csv = "email,permission_date,source,evidence_reference\n" + visitor + "," + proofDate + ",Permission form,Permission record unit-1";
  await assert.rejects(invoke({action:"permission.preview",csv},now,staff),/manager/);
  const permission = await invoke({action:"permission.preview",csv}) as {ready:number;previewToken:string};
  assert.equal(permission.ready,1);
  const before = await db`select count(*)::int as total from crm.events where contact_id=${visit.contact_id}`;
  assert.deepEqual((await invoke({action:"permission.import",csv,previewToken:permission.previewToken,verified:true}) as {imported:number}).imported,1);
  assert.deepEqual(await db`select count(*)::int as total from crm.events where contact_id=${visit.contact_id}`,before);
  await updatePreference(receiptProof,"property");
  assert.deepEqual(await db`select count(*)::int as total from crm.events where contact_id=${visit.contact_id}`,before);
  const [proof] = await db`select opted_in,evidence_reference,actor_id from crm.consent_history where contact_id=${visit.contact_id}`;
  assert.deepEqual(proof,{opted_in:true,evidence_reference:"Permission record unit-1",actor_id:owner.id});
  await invoke({action:"contact.consent",id:visit.contact_id,optedIn:false,source:"Withdrew permission",effectiveOn:proofDate});
  await assert.rejects(invoke({action:"contact.consent",id:visit.contact_id,optedIn:true,source:"Stale opt-in",effectiveOn:proofDate}),/older than a newer preference/);
  assert.equal((await invoke({action:"permission.preview",csv}) as {ready:number}).ready,0);
  await assert.rejects(invoke({action:"permission.import",csv,previewToken:permission.previewToken,verified:true}),/fresh preview/);
  console.log("Verified evidence review, manager approval, replay protection, and newer withdrawal precedence.");

  const template = getId(await invoke({action:"template.save",name:"Bound property follow-up",
    subject:"Visiting {{listing_address}}",html:"<p>Thanks for visiting on {{event_date}}.</p>"}));
  const graph: Graph = { trigger:{kind:"manual"},property:{kind:"open-house",id:event},nodes:[
    {id:"start",kind:"start",next:"send"}, {id:"send",kind:"email",templateId:template,next:"end"},{id:"end",kind:"end"},
  ]};
  const journey = getId(await invoke({action:"journey.save",name:"Pausing a property journey",graph}));
  const first = await invoke({action:"journey.publish",id:journey}) as {versionId:string};
  await invoke({action:"journey.pause",id:journey,paused:true});
  await invoke({action:"listing.save",id:listing,title:"Bayside home",address:"94 Demo Lane, Example City",ownerId:staff.id,published:true});
  const published = await invoke({action:"journey.publish",id:journey}) as {versionId:string};
  assert.notEqual(published.versionId,first.versionId);
  const [paused] = await db`select j.status,a.graph->'propertyContext'->>'address' as original,b.graph->'propertyContext'->>'address' as revised
    from crm.journeys j join crm.journey_versions a on a.id=${first.versionId} join crm.journey_versions b on b.id=j.current_version_id where j.id=${journey}`;
  assert.deepEqual(paused,{status:"paused",original:"92 Demo Lane, Example City",revised:"94 Demo Lane, Example City"});
  await invoke({action:"journey.pause",id:journey,paused:false});
  assert.equal((await db`select status from crm.journeys where id=${journey}`)[0].status,"active");
  console.log("Verified property context snapshots and explicit Resume after publishing a paused journey.");

  const otherEvent = getId(await invoke({action:"openHouse.save",listingId:listing,published:true,startsAt:now.toISOString(),endsAt:future.toISOString()}));
  const [{slug: otherSlug}] = await db`select slug from crm.open_houses where id=${otherEvent}`;
  const olderEmail = address("before-activation");
  const optInVisit = (email: string, propertySlug: string, receipt = false) =>
    submitInquiry({...input,email,propertySlug,receipt,optIn:true,submissionId:randomUUID()},null,new Date());
  async function confirm(email: string) {
    await updatePreference(await mailToken(email,"confirmation"),"confirm");
  }
  await optInVisit(olderEmail,slug);
  const autoGraph: Graph = {...graph, trigger:{kind:"property.received"}};
  const auto = getId(await invoke({action:"journey.save",name:"On new check-in",graph:autoGraph}));
  await assert.rejects(invoke({action:"journey.publish",id:auto},new Date(),staff),/manager/);
  const activation = new Date();
  await invoke({action:"journey.publish",id:auto},activation);
  // The eligible event is written only after confirmation. A pre-activation visit stays historical.
  const optedAlready = address("already-opted");
  await db`insert into crm.contacts (name,email,opted_in) values ('Existing consent',${optedAlready},true)`;
  await optInVisit(optedAlready,slug);
  await optInVisit(optedAlready,slug);
  const newGuest = address("opt-in-after-check-in");
  const otherGuest = address("other-event");
  await optInVisit(newGuest,slug,true);
  await updatePreference(await mailToken(newGuest,"receipt"),"property");
  await optInVisit(otherGuest,otherSlug);
  await planWork(new Date());
  const enrollmentEmails = async () => (await db<{email:string}[]>`select c.email from crm.enrollments e join crm.contacts c on c.id=e.contact_id
    where e.journey_id=${auto} order by c.email`).map((row) => row.email);
  assert.deepEqual(await enrollmentEmails(),[]);
  await submitInquiry({...input,email:optedAlready,propertySlug:slug,receipt:true,optIn:false,submissionId:randomUUID()},null,new Date());
  const repeatProof = await mailToken(optedAlready,"receipt");
  await Promise.all([updatePreference(repeatProof,"property"),updatePreference(repeatProof,"property")]);
  await confirm(newGuest);
  await confirm(otherGuest);
  await confirm(olderEmail);
  await confirm(newGuest);
  await planWork(new Date(Date.now()+100));
  assert.deepEqual(await enrollmentEmails(),[optedAlready,newGuest].sort());
  // Legacy opt-in links do not attest to an inquiry, even after another check-in.
  const legacyEmail = address("legacy-property");
  await optInVisit(legacyEmail,slug);
  const newLink = readToken(await mailToken(legacyEmail,"confirmation"),"confirm");
  const legacyLink = makeToken({...newLink,propertyLabel:undefined});
  await db`update crm.inquiries set property_evidence=null where id=${newLink.inquiryId!}`;
  await optInVisit(legacyEmail,slug);
  await updatePreference(legacyLink,"confirm");
  assert.deepEqual((await db`select i.property_evidence,c.opted_in from crm.inquiries i join crm.contacts c on c.id=i.contact_id
    where i.id=${newLink.inquiryId!}`)[0],{property_evidence:null,opted_in:true});
  await planWork(new Date(Date.now()+100));
  assert.deepEqual(await enrollmentEmails(),[optedAlready,newGuest].sort());
  assert.equal((await db`select count(*)::int as count from crm.events e join crm.contacts c on c.id=e.contact_id
    where e.kind='property.received' and c.email=${newGuest}`)[0].count,1);
  assert.equal((await db`select count(*)::int as count from crm.events e join crm.contacts c on c.id=e.contact_id
    where e.kind='property.received' and c.email=${optedAlready}`)[0].count,1);

  const reviewedEmail = address("reviewed-association"), unverifiedEmail = address("reported-association");
  const propertyTag = "property-proof-" + suffix;
  await db`insert into crm.contacts (name,email,opted_in,tags) values
    ('Review fixture',${reviewedEmail},true,array[${propertyTag}::text]),('Reported fixture',${unverifiedEmail},true,array[${propertyTag}::text])`;
  for (const email of [reviewedEmail,unverifiedEmail]) await optInVisit(email,slug);
  const [reviewed] = await db`select i.id,i.contact_id from crm.inquiries i join crm.contacts c on c.id=i.contact_id where c.email=${reviewedEmail}`;
  await db`update crm.inquiries set property_evidence=null where id=${reviewed.id}`;
  await db`insert into crm.events (contact_id,kind,detail)
    select contact_id,'property.received',jsonb_build_object('inquiryId',id,'inquiredAt',created_at,'listingId',listing_id,
      'openHouseId',open_house_id,'email',original_email) from crm.inquiries where id=${reviewed.id}`;
  const propertySegment = getId(await invoke({action:"segment.save",name:"Property evidence audience",filter:{tags:[propertyTag],status:null}}));
  const propertyBroadcast = getId(await invoke({action:"broadcast.save",name:"Property review fixture",segmentId:propertySegment,
    templateId:template,property:{kind:"open-house",id:event}}));
  const candidate = {id:propertyBroadcast,scheduledAt:"2031-05-06T17:00:00Z"};
  const beforeReview = await invoke({action:"broadcast.preview",...candidate}) as {entries:{email:string;reason:string}[];total:number;previewToken:string};
  assert.equal(beforeReview.total,0);
  assert.ok(beforeReview.entries.every((row) => row.reason === "Property association unverified"));
  assert.deepEqual(await invoke({action:"journey.enroll",id:journey,contactIds:[reviewed.contact_id]},new Date(),manager),{enrolled:0,skipped:1});
  const verify = {action:"lead.verifyProperty",id:reviewed.id,evidence:"Synthetic inquiry record"} as const;
  await assert.rejects(invoke(verify,new Date(),staff),/manager/);
  await invoke(verify,new Date(),manager);
  const [attribution] = await db`select property_evidence,property_verified_by from crm.inquiries where id=${reviewed.id}`;
  assert.deepEqual(attribution,{property_evidence:"manager",property_verified_by:manager.id});
  assert.equal((await db`select count(*)::int as total from crm.activity where contact_id=${reviewed.contact_id} and actor_id=${manager.id}
    and title='Property association verified' and detail like '%Synthetic inquiry record%'`)[0].total,1);
  const reviewedAudience = await invoke({action:"broadcast.preview",...candidate}) as typeof beforeReview;
  assert.equal(reviewedAudience.total,1);
  await assert.rejects(invoke({action:"broadcast.approve",...candidate,previewToken:beforeReview.previewToken}),/fresh preview/);
  await invoke({action:"broadcast.approve",...candidate,previewToken:reviewedAudience.previewToken});
  await planWork(new Date());
  assert.deepEqual(await enrollmentEmails(),[optedAlready,newGuest].sort());
  assert.deepEqual(await invoke({action:"journey.enroll",id:journey,contactIds:[reviewed.contact_id]},new Date(),manager),{enrolled:1,skipped:0});

  const triggerTag = "property-entry-" + suffix;
  const taggedJourney = getId(await invoke({action:"journey.save",name:"Property tag journey",
    graph:{...graph,trigger:{kind:"tag.added",value:triggerTag}}}));
  await invoke({action:"journey.publish",id:taggedJourney},new Date());
  const [confirmedContact] = await db`select id from crm.contacts where email=${optedAlready}`;
  const lateEmail = address("later-proof");
  const [lateContact] = await db`insert into crm.contacts (name,email,opted_in) values ('Later proof fixture',${lateEmail},true) returning id`;
  await submitInquiry({...input,email:lateEmail,receipt:true,submissionId:randomUUID()},null,new Date());
  await invoke({action:"contact.bulk",ids:[reviewed.contact_id,confirmedContact.id,lateContact.id],change:{kind:"tags",tags:[triggerTag]}},new Date());
  await updatePreference(await mailToken(lateEmail,"receipt"),"property");
  await planWork(new Date(Date.now()+100));
  assert.deepEqual((await db`select contact_id from crm.enrollments where journey_id=${taggedJourney}`).map((row)=>row.contact_id),[confirmedContact.id]);

  const laterTag = "withdrawn-tag-" + suffix;
  const laterJourney = getId(await invoke({action:"journey.save",name:"Property tag withdrawal",
    graph:{...graph,trigger:{kind:"tag.added",value:laterTag}}}));
  await invoke({action:"journey.publish",id:laterJourney},new Date());
  await invoke({action:"contact.bulk",ids:[confirmedContact.id],change:{kind:"tags",tags:[laterTag]}},new Date());
  await updatePreference(makeToken({purpose:"unsubscribe",contactId:confirmedContact.id,email:optedAlready,issuedAt:Date.now()}),"unsubscribe");
  await submitInquiry({...input,email:optedAlready,propertySlug:undefined,receipt:false,optIn:true,submissionId:randomUUID()},null,new Date());
  await confirm(optedAlready);
  await planWork(new Date(Date.now()+100));
  assert.equal((await db`select count(*)::int as total from crm.enrollments where journey_id=${laterJourney}`)[0].total,0);

  for (const kind of ["receipt","confirmation","repeat-receipt"] as const) {
    const reviewedFirst = address("review-before-"+kind);
    if (kind !== "confirmation") {
      await db`insert into crm.contacts (name,email,opted_in) values ('Reviewed before receipt',${reviewedFirst},true)`;
    }
    await submitInquiry({...input,email:reviewedFirst,receipt:kind==="receipt",optIn:kind==="confirmation",submissionId:randomUUID()},null,new Date());
    const [record] = await db`select id,contact_id from crm.inquiries where original_email=${reviewedFirst}`;
    await invoke({action:"lead.verifyProperty",id:record.id,evidence:"Synthetic manager review before mailbox proof"},new Date(),manager);
    assert.equal((await db`select count(*)::int as total from crm.events where contact_id=${record.contact_id} and kind='property.received'`)[0].total,0);
    if (kind === "repeat-receipt") await submitInquiry({...input,email:reviewedFirst,receipt:true,submissionId:randomUUID()},null,new Date());
    const link = await mailToken(reviewedFirst,kind==="confirmation" ? "confirmation" : "receipt");
    const purpose = kind === "confirmation" ? "confirm" : "property";
    await Promise.all([updatePreference(link,purpose),updatePreference(link,purpose)]);
    const [proof] = await db`select i.property_evidence,i.property_verified_by,i.property_email_verified_at is not null as email_proved,c.opted_in
      from crm.inquiries i join crm.contacts c on c.id=i.contact_id where i.id=${record.id}`;
    assert.deepEqual(proof,{property_evidence:"email",property_verified_by:null,email_proved:true,opted_in:true});
    assert.equal((await db`select count(*)::int as total from crm.activity where contact_id=${record.contact_id} and title='Property association verified'`)[0].total,1);
    assert.equal((await db`select count(*)::int as total from crm.events where contact_id=${record.contact_id} and kind='property.received'`)[0].total,1);
    await planWork(new Date(Date.now()+100));
    assert.equal((await db`select count(*)::int as total from crm.enrollments where contact_id=${record.contact_id} and journey_id=${auto}`)[0].total,1);
  }

  const changeContact = (id:string,email:string,status:"lead"|"archived"="lead") => invoke({action:"contact.save",
    contact:{id,name:"Synthetic proof fixture",email,phone:"",companyId:null,status,tags:[]}},new Date());
  const reviewedAfter = address("review-after-mailbox");
  await submitInquiry({...input,email:reviewedAfter,receipt:true,submissionId:randomUUID()},null,new Date());
  const earlierProof = await mailToken(reviewedAfter,"receipt");
  await updatePreference(earlierProof,"property");
  const [earlierInquiry] = await db`select id,contact_id from crm.inquiries where original_email=${reviewedAfter}`;
  await changeContact(earlierInquiry.contact_id,address("review-after-mailbox-temporary"));
  await invoke({action:"lead.verifyProperty",id:earlierInquiry.id,evidence:"Synthetic review after address change"},new Date(),manager);
  await changeContact(earlierInquiry.contact_id,reviewedAfter);
  await invoke({action:"contact.consent",id:earlierInquiry.contact_id,optedIn:true,source:"Synthetic permission after review",effectiveOn:proofDate},new Date());
  await updatePreference(earlierProof,"property");
  assert.deepEqual((await db`select property_evidence,property_email_verified_at is not null as email_proved from crm.inquiries where id=${earlierInquiry.id}`)[0],
    {property_evidence:"manager",email_proved:true});
  assert.equal((await db`select count(*)::int as total from crm.events where contact_id=${earlierInquiry.contact_id} and kind='property.received'`)[0].total,0);

  const reusedEmail = address("reassigned");
  await optInVisit(reusedEmail,slug);
  const priorLink = await mailToken(reusedEmail,"confirmation");
  const [{id:originalContact}] = await db`select id from crm.contacts where email=${reusedEmail}`;
  await changeContact(originalContact,address("reassigned-temporary"));
  const otherContact = getId(await invoke({action:"contact.save",contact:{name:"Temporary recipient",email:reusedEmail,
    phone:"",companyId:null,status:"lead",tags:[]}},new Date()));
  await invoke({action:"contact.consent",id:otherContact,optedIn:false,source:"Synthetic address withdrawal",effectiveOn:proofDate},new Date());
  await changeContact(otherContact,address("reassigned-other"));
  await changeContact(originalContact,reusedEmail);
  await assert.rejects(updatePreference(priorLink,"confirm"),/expired/);
  assert.equal((await db`select opted_in from crm.contacts where id=${originalContact}`)[0].opted_in,false);
  assert.equal((await db`select property_evidence from crm.inquiries where contact_id=${originalContact}`)[0].property_evidence,"reported");

  for (const failure of ["archived","suppressed","missing-inquiry"] as const) {
    const blockedEmail = address("combined-"+failure);
    await optInVisit(blockedEmail,slug);
    const link = await mailToken(blockedEmail,"confirmation");
    const details = readToken(link,"confirm");
    const blockedId = details.contactId!;
    await invoke({action:"contact.consent",id:blockedId,optedIn:true,source:"Synthetic permission",effectiveOn:proofDate},new Date());
    if (failure === "archived") await changeContact(blockedId,blockedEmail,"archived");
    if (failure === "suppressed") await db`insert into crm.suppression (email,reason) values (${blockedEmail},'bounced')`;
    const rejectedLink = failure === "missing-inquiry" ? makeToken({...details,inquiryId:randomUUID()}) : link;
    await assert.rejects(updatePreference(rejectedLink,"confirm"),/invalid or expired/);
    assert.equal((await db`select property_evidence from crm.inquiries where id=${details.inquiryId!}`)[0].property_evidence,"reported");
  }

  const changedEmail = address("old-address");
  await submitInquiry({...input,email:changedEmail,propertySlug:otherSlug,receipt:true,submissionId:randomUUID()},null,new Date());
  const staleProof = await mailToken(changedEmail,"receipt");
  await db`update crm.contacts set email=${address("new-address")} where email=${changedEmail}`;
  await assert.rejects(updatePreference(staleProof,"property"),/older email address/);
  const withdrawnEmail = address("withdrawn-association");
  const [withdrawn] = await db`insert into crm.contacts (name,email,opted_in) values ('Withdrawal fixture',${withdrawnEmail},true) returning id`;
  await submitInquiry({...input,email:withdrawnEmail,propertySlug:slug,receipt:true,submissionId:randomUUID()},null,new Date());
  const withdrawnProof = await mailToken(withdrawnEmail,"receipt");
  await invoke({action:"contact.consent",id:withdrawn.id,optedIn:false,source:"Synthetic withdrawal",effectiveOn:proofDate});
  await updatePreference(withdrawnProof,"property");
  assert.equal((await db`select opted_in from crm.contacts where id=${withdrawn.id}`)[0].opted_in,false);
  assert.equal((await db`select count(*)::int as total from crm.events where contact_id=${withdrawn.id} and kind='property.received'`)[0].total,0);
  const manual = getId(await invoke({action:"lead.create",contactId:withdrawn.id,ownerId:staff.id,source:"Phone inquiry",
    message:"Synthetic follow-up",listingId:listing},new Date(),staff));
  assert.deepEqual((await db`select property_evidence,property_verified_by from crm.inquiries where id=${manual}`)[0],
    {property_evidence:"member",property_verified_by:staff.id});
  console.log("Verified property association, separate email permission, authorized review, and event-scoped follow-up.");

  const [suppressedContact] = await db`select c.id as contact_id,i.id as inquiry_id from crm.contacts c join crm.inquiries i on i.contact_id=c.id where c.email=${otherGuest}`;
  await db`insert into crm.suppression (email,reason) values (${otherGuest},'bounced')`;
  await assert.rejects(invoke({...direct, id:suppressedContact.contact_id,recipient:otherGuest,intentId:randomUUID(),
    context:{kind:"inquiry",id:suppressedContact.inquiry_id}},now,staff),/suppressed/);
  await assert.rejects(invoke({action:"contact.consent",id:suppressedContact.contact_id,optedIn:true,source:"Blocked contact",effectiveOn:proofDate}),
    /suppressed/);

  const sharedNetwork = "192.0.2.10";
  const rateTime = new Date(Math.floor((Date.now()+3_600_000)/600_000)*600_000);
  for (let n=0; n<40; n++) {
    await submitInquiry({...input,receipt:false,submissionId:randomUUID(),propertySlug:otherSlug,email:address("network-"+n)},sharedNetwork,rateTime);
  }
  await assert.rejects(submitInquiry({...input,receipt:false,submissionId:randomUUID(),propertySlug:otherSlug,email:address("network-extra")},sharedNetwork,rateTime),/multiple requests/);
  console.log("Verified a shared open-house network can submit 40 visits within a ten-minute window and retains a rate limit.");

  const isolatedWindow = new Date("2031-05-05T17:00:00Z");
  const general = (addressKey: string, when = isolatedWindow) => submitInquiry({ ...input, propertySlug:undefined,
    email:address("rate-fixture"),receipt:false,submissionId:randomUUID() },addressKey,when);
  for (let n=0; n<10; n++) await general("192.0.2.50");
  await Promise.all(Array.from({length:71}, () => assert.rejects(general("192.0.2.50"),/multiple requests/)));
  for (let visitor=51; visitor<58; visitor++) {
    for (let n=0; n<10; n++) await general("192.0.2." + visitor);
  }
  await assert.rejects(general("192.0.2.58"),/multiple requests/);
  await general("192.0.2.58",new Date(isolatedWindow.getTime()+600_000));

  // The far-future quota cell and synthetic inbox event exercise the true worker without touching a sender.
  const sendAt = new Date("2031-06-03T17:00:00Z");
  const sendDay = quotaDay(sendAt);
  await db`update crm.outbox set state='cancelled' where state='queued'`;
  await db`update crm.enrollments set status='stopped' where status='active'`;
  const issued = new Date("2031-05-15T00:00:00Z");
  const expires = new Date("2031-05-17T00:00:00Z");
  const deferredEmail = address("deferred-confirmation");
  await submitInquiry({...input,email:deferredEmail,propertySlug:listingSlug,optIn:true,receipt:true,submissionId:randomUUID()},null,issued);
  for (const day of [issued,new Date("2031-05-16T00:00:00Z")]) {
    await transaction((sql) => observeQuota(sql,100,day));
    assert.equal(await claimMessage(day),null);
  }
  assert.equal(await claimMessage(expires),null);
  assert.deepEqual([...(await db`select kind,state,attempts from crm.outbox where recipient=${deferredEmail} order by kind`)],[
    {kind:"confirmation",state:"cancelled",attempts:0},{kind:"receipt",state:"cancelled",attempts:0}]);
  assert.equal((await db`select count(*)::int as total from crm.email_slots s join crm.outbox o on o.id=s.message_id
    where o.recipient=${deferredEmail}`)[0].total,0);
  const uncertainEmail = address("uncertain-confirmation");
  const uncertainIssued = new Date("2031-05-20T00:00:00Z");
  const beforeExpiry = new Date("2031-05-21T23:59:59Z");
  await submitInquiry({...input,email:uncertainEmail,propertySlug:undefined,receipt:false,optIn:true,submissionId:randomUUID()},null,uncertainIssued);
  const uncertain = await claimMessage(beforeExpiry);
  assert.equal(uncertain?.recipient,uncertainEmail);
  await finishMessage(uncertain!,{state:"retry",note:"Synthetic uncertain outcome."},beforeExpiry);
  await updatePreference(makeToken({purpose:"unsubscribe",contactId:uncertain!.contact_id!,email:uncertainEmail,issuedAt:Date.now()}),"unsubscribe");
  assert.equal(await claimMessage(new Date("2031-05-22T00:00:00Z")),null);
  assert.deepEqual((await db`select state,attempts from crm.outbox where recipient=${uncertainEmail}`)[0],{state:"review",attempts:1});
  const boundaryEmail = address("dispatch-boundary");
  const boundaryStart = new Date("2031-05-24T00:00:00Z");
  const boundaryEnd = new Date("2031-05-26T00:00:00Z");
  await submitInquiry({...input,email:boundaryEmail,propertySlug:undefined,receipt:false,optIn:true,submissionId:randomUUID()},null,boundaryStart);
  const boundary = await claimMessage(new Date(boundaryEnd.getTime()-1));
  assert.equal(boundary?.recipient,boundaryEmail);
  const expired = await deliver(boundary!,boundaryEnd);
  assert.equal(expired.state,"expired");
  await finishMessage(boundary!,expired,boundaryEnd);
  assert.deepEqual((await db`select state,attempts,first_attempt_at from crm.outbox where id=${boundary!.id}`)[0],
    {state:"cancelled",attempts:0,first_attempt_at:null});
  assert.equal((await db`select count(*)::int as total from crm.email_slots where message_id=${boundary!.id}`)[0].total,0);
  for (const [issuedAt,initialAttempt,cutoff] of [
    ["2031-05-27T01:00:00Z","2031-05-28T23:50:00Z","2031-05-29T01:00:00Z"],
    ["2031-05-30T12:00:00Z","2031-06-01T11:50:00Z","2031-06-01T12:00:00Z"],
  ]) {
    const email=address("retry-boundary-"+issuedAt.slice(8,10));
    await submitInquiry({...input,email,propertySlug:undefined,receipt:false,optIn:true,submissionId:randomUUID()},null,new Date(issuedAt));
    const first = await claimMessage(new Date(initialAttempt));
    assert.equal(first?.recipient,email);
    await finishMessage(first!,{state:"retry",note:"Synthetic uncertain outcome."},new Date(initialAttempt));
    const retry = await claimMessage(new Date(new Date(cutoff).getTime()-1));
    assert.equal(retry?.id,first?.id);
    const result = await deliver(retry!,new Date(cutoff));
    assert.equal(result.state,"expired");
    await finishMessage(retry!,result,new Date(cutoff));
    assert.deepEqual((await db`select state,attempts,first_attempt_at from crm.outbox where id=${first!.id}`)[0],
      {state:"review",attempts:1,first_attempt_at:new Date(initialAttempt)});
    assert.deepEqual((await db`select day::text as day from crm.email_slots where message_id=${first!.id}`).map(row=>row.day),[quotaDay(new Date(initialAttempt))]);
  }
  console.log("Verified immutable link expiry across full quota days and uncertain attempts.");
  const tag = "quota-" + suffix;
  await db`insert into crm.contacts (name,email,opted_in,tags)
    select 'Quota visitor ' || n,'visitor-' || n || '-' || ${suffix}::text || '@crm.test',true,array[${tag}::text] from generate_series(1,100) n`;
  const segment = getId(await invoke({action:"segment.save",name:"Quota audience",filter:{tags:[tag],status:null}}));
  const generic = getId(await invoke({action:"template.save",name:"Market note",subject:"Market note",html:"<p>Here is the market update.</p>"}));
  const broadcast = getId(await invoke({action:"broadcast.save",name:"Market note",segmentId:segment,templateId:generic}));
  const request = { id:broadcast,scheduledAt:sendAt.toISOString() };
  const [journeyContact] = await db`insert into crm.contacts (name,email,opted_in)
    values ('Journey recipient',${address("journey")},true) returning id`;
  const mixture = getId(await invoke({action:"journey.save",name:"Queue mixture",graph:{trigger:{kind:"manual"},nodes:[
    {id:"start",kind:"start",next:"email"},{id:"email",kind:"email",templateId:generic,next:"end"},{id:"end",kind:"end"},
  ]}}));
  await invoke({action:"journey.publish",id:mixture},sendAt);
  await invoke({action:"journey.enroll",id:mixture,contactIds:[journeyContact.id]},sendAt);
  await planWork(sendAt);
  await handleResendEvent("received-" + suffix,{type:"email.received",created_at:sendAt.toISOString(),
    data:{email_id:"external-" + suffix,from:address("sender"),to:["unknown@crm.test"]}});
  await transaction((sql) => enqueue(sql,{kind:"test",now:sendAt,mail:plainMail(address("test"),"Approved fixture","Synthetic test.")}));
  const directLater = getId(await invoke({...direct,intentId:randomUUID()},new Date(sendAt.getTime()+1),staff));
  const crowded = await invoke({action:"broadcast.preview",...request}) as {available:number;total:number;previewToken:string};
  assert.deepEqual([crowded.total,crowded.available],[100,96]);
  await assert.rejects(invoke({action:"broadcast.approve",...request,previewToken:crowded.previewToken}),/exceeds/);
  await db`update crm.contacts set opted_in=false where email in ${db([97,98,99,100].map((n) => "visitor-"+n+"-"+suffix+"@crm.test"))}`;
  const ready = await invoke({action:"broadcast.preview",...request}) as typeof crowded;
  assert.equal(ready.total,96);
  await invoke({action:"broadcast.approve",...request,previewToken:ready.previewToken});
  const second = getId(await invoke({action:"broadcast.save",name:"Overlap",segmentId:segment,templateId:generic}));
  const overlap = await invoke({action:"broadcast.preview",id:second,scheduledAt:sendAt.toISOString()}) as typeof crowded;
  assert.equal(overlap.total,0);
  const firstClaim = await claimMessage(sendAt);
  assert.equal(firstClaim?.kind,"test");
  const throttleUntil = new Date(sendAt.getTime()+5*60_000);
  await finishMessage(firstClaim!,{state:"retry",note:"Synthetic throttling",definite:true,holdUntil:throttleUntil},sendAt);
  assert.equal(await claimMessage(sendAt),null);
  const directClaim = await claimMessage(throttleUntil);
  assert.equal(directClaim?.id,directLater);
  await finishMessage(directClaim!,await deliver(directClaim!),throttleUntil);
  const retried = await claimMessage(throttleUntil);
  assert.equal(retried?.id,firstClaim?.id);
  await finishMessage(retried!,await deliver(retried!),throttleUntil);
  for (let tick = 1; tick <= 4; tick++) await runWorker({now:new Date(sendAt.getTime()+tick*5*60_000)});
  const [usage] = await db`select count(*)::int as used from crm.email_slots where day=${sendDay} and attempted_at is not null`;
  assert.equal(usage.used,99);
  const report = await transaction((sql) => campaignReport(sql,"broadcast",broadcast,"",4));
  assert.equal((await db`select state from crm.outbox where id=${directLater}`)[0].state,"simulated");
  assert.deepEqual([report.simulated,report.total,report.page,report.rows.length],[96,96,4,21]);
  assert.equal(await transaction(async (sql) => (await campaignOutcomes(sql,"broadcast",broadcast)).length),96);
  const extra = await transaction((sql) => enqueue(sql,{kind:"test",now:sendAt,mail:plainMail(address("extra"),"Extra","Synthetic test.")}));
  await runWorker({now:new Date(sendAt.getTime()+30*60_000)});
  assert.deepEqual((await db`select state from crm.outbox where id=${extra ?? null}`)[0],{state:"queued"});
  await runWorker({now:new Date("2031-06-04T00:00:00Z")});
  assert.deepEqual((await db`select state from crm.outbox where id=${extra ?? null}`)[0],{state:"simulated"});
  const late = getId(await invoke({action:"broadcast.save",name:"Expired market note",segmentId:segment,templateId:generic}));
  const nextDate = new Date("2031-06-04T17:00:00Z");
  const lateRequest = {id:late,scheduledAt:nextDate.toISOString()};
  const lateView = await invoke({action:"broadcast.preview",...lateRequest}) as typeof crowded & {last:Date};
  assert.ok(lateView.available>=96);
  await invoke({action:"broadcast.approve",...lateRequest,previewToken:lateView.previewToken});
  const claim = await claimMessage(nextDate);
  assert.equal(claim?.kind,"broadcast");
  await finishMessage(claim!,{state:"retry",note:"Acceptance was uncertain."},nextDate);
  await runWorker({now:new Date(lateView.last)});
  const lateReport = await transaction((sql) => campaignReport(sql,"broadcast",late));
  assert.deepEqual([lateReport.missed,lateReport.review,lateReport.simulated],[95,1,0]);
  console.log("Verified shared UTC cap, inbound headroom, reservations, retries, UTC reset, full results, and cutoff.");

  const reviewLabel = "review-fixture-" + suffix;
  await db`insert into crm.outbox (kind,recipient,payload,state,created_at,first_attempt_at,attempts)
    select 'test',${reviewLabel} || n || '@crm.test',jsonb_build_object('subject','Synthetic review'),'review',
      '2000-01-01T00:00:00Z'::timestamptz + n * interval '1 minute','2000-01-01T00:00:00Z'::timestamptz,1
    from generate_series(1,26) n`;
  await db`insert into crm.outbox (kind,recipient,payload,state,created_at)
    select 'test','newer-' || n || '@crm.test',jsonb_build_object('subject','Synthetic history'),'simulated',
      '2001-01-01T00:00:00Z'::timestamptz + n * interval '1 minute' from generate_series(1,501) n`;
  const reviewRequest = {action:"outbox.reviews",search:reviewLabel.toUpperCase(),page:1} as const;
  await assert.rejects(invoke(reviewRequest,now,staff),/manager/);
  const reviews = await invoke(reviewRequest,now,manager) as {matching:number;page:number;rows:{id:string;recipient:string}[]};
  assert.deepEqual([reviews.matching,reviews.page,reviews.rows.length],[26,1,25]);
  const secondPage = await invoke({...reviewRequest,page:2},now,manager) as typeof reviews;
  assert.equal(secondPage.rows.length,1);
  const oldest = secondPage.rows[0];
  assert.equal(oldest.recipient,reviewLabel+"1@crm.test");
  await assert.rejects(invoke({action:"outbox.resolve",id:oldest.id,providerId:null},now,staff),/manager/);
  await invoke({action:"outbox.resolve",id:oldest.id,providerId:null},now,manager);
  assert.deepEqual((await db`select state,attempts,provider_id from crm.outbox where id=${oldest.id}`)[0],{state:"failed",attempts:1,provider_id:null});
  assert.equal((await invoke({...reviewRequest,page:2},now,manager) as typeof reviews).page,1);
  const recordedProvider = randomUUID();
  const providerDate = new Date("2000-01-01T00:00:00Z");
  const [attributed] = await db`insert into crm.outbox (kind,recipient,payload,state,provider_id,accepted_at,first_attempt_at,attempts)
    values ('test',${address("attributed-review")},jsonb_build_object('subject','Synthetic provider outcome'),'review',
      ${recordedProvider},${providerDate},${providerDate},1) returning id`;
  await assert.rejects(invoke({action:"outbox.resolve",id:attributed.id,providerId:randomUUID()},now,manager),/provider ID already recorded/);
  await assert.rejects(invoke({action:"outbox.resolve",id:attributed.id,providerId:null},now,manager),/acceptance is already recorded/);
  await invoke({action:"outbox.resolve",id:attributed.id,providerId:recordedProvider},now,manager);
  assert.deepEqual((await db`select state,provider_id,accepted_at,attempts from crm.outbox where id=${attributed.id}`)[0],
    {state:"accepted",provider_id:recordedProvider,accepted_at:providerDate,attempts:1});
  console.log("Verified discovery, pagination and authorized resolution of older delivery reviews.");
} finally {
  await db.end();
}
