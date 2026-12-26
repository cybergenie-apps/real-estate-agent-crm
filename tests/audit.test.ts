import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Member } from "../lib/auth";
import { campaignAction } from "../lib/campaigns";
import { crmAction, contactById } from "../lib/crm";
import { database, lockWorkspace, transaction } from "../lib/db";
import { action, type Action, type Graph } from "../lib/domain";
import { demoProfileForTests } from "../lib/demo-profile.mjs";
import { updatePreference, submitInquiry } from "../lib/intake";
import { runWorker } from "../lib/journey-worker";
import { deliver } from "../lib/outbox";
import { handleResendEvent } from "../lib/resend-events";

Object.assign(process.env, demoProfileForTests());
const sql=database();
const [owner]=await sql<Member[]>`select id,name,role from crm.members where role='owner'`;
const [staff]=await sql<Member[]>`select id,name,role from crm.members where role='staff'`;
assert.ok(owner && staff);
const suffix=randomUUID().slice(0,8);
const emailFor=(name:string) => name + "-" + suffix + "@audit.test";
const payload=async (value:Action, member=owner, time=new Date()) => transaction(async (db) => {
  await lockWorkspace(db);
  const input=action.parse(value);
  return await crmAction(db,member,input) ?? await campaignAction(db,member,input,time);
});
const record=async (value:Action) => (await payload(value) as {id:string}).id;
const dateToday = new Date().toISOString().slice(0,10);
async function person(name:string,options:{email?:string;phone?:string;opted?:boolean}={}) {
  const id=await record({action:"contact.save",contact:{name,email:options.email ?? emailFor(name.toLowerCase()),
    phone:options.phone ?? "",companyId:null,status:"lead",tags:[],ownerId:staff.id,source:"Referral"}});
  if (options.opted) await payload({action:"contact.consent",id,optedIn:true,source:"Synthetic audit fixture",effectiveOn:dateToday});
  return id;
}

try {
  const key="interest_" + suffix;
  const field:Action={action:"field.save",entity:"contact",key,label:"Interest "+suffix,kind:"select",choices:["Install","Support"],active:true};
  await assert.rejects(payload(field,staff),/owner/);
  await payload(field);
  const phone=await person("Phone only",{email:"",phone:"+1 415-555-0158"});
  await assert.rejects(payload({action:"contact.consent",id:phone,optedIn:true,source:"Synthetic permission",effectiveOn:dateToday}),/email address/);
  await assert.rejects(payload({action:"contact.save",contact:{id:phone,name:"Phone only",email:"",phone:"+14155550158",companyId:null,
    status:"lead",tags:[],custom:{[key]:"Wrong"}}}),/valid value/);
  await payload({action:"contact.save",contact:{id:phone,name:"Phone only",email:"",phone:"+14155550158",companyId:null,
    status:"lead",tags:[],custom:{[key]:"Install"}}});
  const csv="name,phone,source,custom."+key+"\nExport Candidate,+1 415-555-0179,Event,Support\nDuplicate,+1 415-555-0158,Event,Install";
  const preview=await payload({action:"csv.preview",csv}) as {mapping:Record<string,number>;rows:{status:string}[]};
  assert.deepEqual(preview.rows.map((row)=>row.status),["ready","duplicate"]);
  const imported=await payload({action:"csv.import",csv,mapping:preview.mapping}) as {imported:number};
  assert.equal(imported.imported,1);
  await payload({...field,active:false});
  const [saved]=await sql`select custom,owner_id,source,opted_in from crm.contacts where id=${phone}`;
  assert.deepEqual([saved.custom[key],saved.owner_id,saved.source,saved.opted_in],["Install",staff.id,"Referral",false]);
  console.log("Verified phone-only records, ownership, custom-field validation and retirement, and mapped CSV duplicates.");

  const primary=await person("Primary",{opted:false});
  const aliasEmail=emailFor("alias");
  const duplicate=await person("Duplicate",{email:aliasEmail,opted:true});
  const inquiry=await record({action:"lead.create",contactId:duplicate,ownerId:staff.id,source:"Referral",message:"Quote for a new project."});
  const [firstTask]=await sql`select task_id from crm.inquiries where id=${inquiry}`;
  await payload({action:"lead.update",id:inquiry,ownerId:staff.id,state:"closed",note:"Declined before qualification."});
  assert.ok((await sql`select done_at from crm.tasks where id=${firstTask.task_id}`)[0].done_at);
  await payload({action:"lead.update",id:inquiry,ownerId:staff.id,state:"working",note:"Customer requested a new quote."});
  const [reopened]=await sql`select i.task_id,t.done_at from crm.inquiries i join crm.tasks t on t.id=i.task_id where i.id=${inquiry}`;
  assert.notEqual(reopened.task_id,firstTask.task_id);
  assert.equal(reopened.done_at,null);
  const [stage]=await sql`select id from crm.stages where outcome='open' order by position limit 1`;
  const convert={action:"lead.convert" as const,id:inquiry,title:"New project",stageId:stage.id,amountCents:125_000};
  const result=await Promise.all([payload(convert,staff),payload(convert,staff)]) as {id:string}[];
  assert.equal(result[0].id,result[1].id);
  const [converted]=await sql`select i.state,i.deal_id,d.owner_id,t.deal_id as task_deal from crm.inquiries i
    join crm.deals d on d.id=i.deal_id join crm.tasks t on t.id=i.task_id where i.id=${inquiry}`;
  assert.deepEqual([converted.state,converted.owner_id,converted.task_deal],["converted",staff.id,result[0].id]);
  const [lost]=await sql`select id from crm.stages where outcome='lost' limit 1`;
  await payload({action:"deal.save",id:result[0].id,title:"New project",contactId:duplicate,stageId:lost.id,amountCents:125_000,
    ownerId:staff.id,closeOn:null,notes:"",lossReason:"Timing"});
  const [closed]=await sql`select closed_at,loss_reason from crm.deals where id=${result[0].id}`;
  assert.ok(closed.closed_at);assert.equal(closed.loss_reason,"Timing");

  await assert.rejects(payload({action:"contact.merge",sourceId:duplicate,targetId:primary},staff),/manager/);
  await payload({action:"contact.merge",sourceId:duplicate,targetId:primary});
  const [retired]=await sql`select status,opted_in,merged_into_id from crm.contacts where id=${duplicate}`;
  assert.deepEqual([retired.status,retired.opted_in,retired.merged_into_id],["archived",false,primary]);
  const [destination]=await sql`select contact_id from crm.deals where id=${result[0].id}`;
  assert.equal(destination.contact_id,primary);
  const [permission]=await sql`select opted_in from crm.contacts where id=${primary}`;
  assert.equal(permission.opted_in,false);
  const request={submissionId:randomUUID(),email:aliasEmail,name:"Duplicate",phone:"",message:"A later inquiry",optIn:true};
  assert.equal((await submitInquiry(request,null)).confirmationQueued,false);
  const [followup]=await sql`select contact_id,original_email from crm.inquiries where submission_id=${request.submissionId}`;
  assert.deepEqual([followup.contact_id,followup.original_email],[primary,aliasEmail]);
  console.log("Verified duplicate-safe lead conversion and merge, historical identity, and consent isolation.");

  const sender=await person("journeya",{opted:true});
  const goal=await person("journeyb",{opted:true});
  const template=await record({action:"template.save",name:"Follow up after quote "+suffix,subject:"Quote for {{first_name}}",html:"<p>Find out more.</p>"});
  const graph:Graph={trigger:{kind:"manual"},exit:{kind:"tag",value:"sale-"+suffix},nodes:[
    {id:"start",kind:"start",next:"task"}, {id:"task",kind:"task",title:"Prepare spec "+suffix,ownerId:staff.id,days:0,next:"email"},
    {id:"email",kind:"email",templateId:template,next:"wait"},
    {id:"wait",kind:"wait",event:"email.clicked",days:1,yes:"clicked",no:"end"},
    {id:"clicked",kind:"task",title:"Review recorded link click "+suffix,ownerId:staff.id,days:1,next:"end"},
    {id:"end",kind:"end"},
  ]};
  const journey=await record({action:"journey.save",name:"Audit journey "+suffix,graph});
  const before=await sql`select (select count(*) from crm.tasks) as tasks,(select count(*) from crm.outbox) as mail`;
  const simulation=await payload({action:"journey.simulate",graph,contactId:sender,waitResult:"event"},staff) as {eligible:boolean;steps:{action:string}[]};
  assert.equal(simulation.eligible,true);
  assert.equal(simulation.steps.filter((step)=>step.action==="Create task").length,2);
  assert.deepEqual(await sql`select (select count(*) from crm.tasks) as tasks,(select count(*) from crm.outbox) as mail`,before);
  const start=new Date(Date.now()+2000);
  await payload({action:"journey.publish",id:journey},owner,start);
  await payload({action:"journey.enroll",id:journey,contactIds:[sender,goal]},owner,start);
  const [held]=await sql`select id from crm.enrollments where contact_id=${goal} and journey_id=${journey}`;
  await assert.rejects(payload({action:"journey.runControl",id:held.id,operation:"pause"},staff),/manager/);
  await payload({action:"journey.runControl",id:held.id,operation:"pause"},owner,start);
  const [name]=await sql`select name,email from crm.contacts where id=${goal}`;
  await payload({action:"contact.save",contact:{id:goal,name:name.name,email:name.email,phone:"",companyId:null,status:"lead",tags:["sale-"+suffix]}});
  const providerId=randomUUID();
  await runWorker({now:start,send:async (message) => message.contact_id===sender ? {state:"accepted",providerId} : deliver(message)});
  assert.equal((await sql`select id from crm.tasks where contact_id=${goal}`).length,0);
  const [stopped]=await sql`select status,reason from crm.enrollments where id=${held.id}`;
  assert.deepEqual([stopped.status,stopped.reason],["stopped","Exit goal matched."]);
  const [sent]=await sql`select id,payload,enrollment_id from crm.outbox where provider_id=${providerId}`;
  assert.ok(sent);
  const after=new Date(start.getTime()+1000);
  const fixture={created_at:after.toISOString(),data:{email_id:providerId}};
  const oldTracking=process.env.EMAIL_TRACKING_ENABLED;
  process.env.EMAIL_TRACKING_ENABLED="true";
  try {
    await sql`update crm.outbox set tracking_at_send=true where id=${sent.id}`;
    await handleResendEvent("delivered-"+suffix,{...fixture,type:"email.delivered"});
    await handleResendEvent("open-"+suffix,{...fixture,type:"email.opened"});
    await sql`insert into crm.events(contact_id,kind,detail,happened_at)
      values(${sender},'email.clicked',${sql.json({enrollmentId:randomUUID(),messageId:randomUUID()})},${after})`;
    await runWorker({now:after});
    assert.equal((await sql`select id from crm.tasks where contact_id=${sender} and title=${"Review recorded link click "+suffix}`).length,0);
    await handleResendEvent("click-"+suffix,{...fixture,type:"email.clicked"});
    await handleResendEvent("click-again-"+suffix,{...fixture,type:"email.clicked"});
    await Promise.all([runWorker({now:after}),runWorker({now:after})]);
  } finally {
    if (oldTracking===undefined) delete process.env.EMAIL_TRACKING_ENABLED;
    else process.env.EMAIL_TRACKING_ENABLED=oldTracking;
  }
  const followTasks=await sql`select id from crm.tasks where contact_id=${sender} and title=${"Review recorded link click "+suffix}`;
  assert.equal(followTasks.length,1);
  const [signal]=await sql`select count(*)::int as total from crm.events where kind='email.clicked' and detail->>'messageId'=${sent.id}`;
  assert.equal(signal.total,1);
  const log=await payload({action:"journey.runLog",id:sent.enrollment_id},staff) as {rows:{event:string}[]};
  assert.deepEqual(log.rows.map((entry)=>entry.event),["finished","task created","event","waiting","accepted","queued","task created","enrolled"]);

  const unsubscribe=String(sent.payload.headers["List-Unsubscribe"]).split("/unsubscribe/")[1].slice(0,-1);
  await updatePreference(unsubscribe,"unsubscribe");
  await updatePreference(unsubscribe,"unsubscribe");
  const report=await payload({action:"campaign.report",entity:"journey",id:journey}) as Record<string,number>;
  assert.deepEqual([report.total,report.accepted,report.delivered,report.tracked,report.opens,report.clicks,report.unsubscribes],
    [1,1,1,1,1,1,1]);
  await transaction(async (db) => {
    assert.equal((await contactById(db,sender)).opted_in,false);
  });
  console.log("Verified side-effect-free preview, individual pause, exit goals, scoped click waits, exactly-once tasks, and measured campaign results.");

  const [demo]=await sql`select id from crm.outbox where kind='journey' and recipient='jordan@fieldnote.example' and state='simulated' order by created_at limit 1`;
  assert.ok(demo);
  await payload({action:"demo.reply",id:demo.id});
  const [inbound]=await sql`select id from crm.inbound where outbound_id=${demo.id} and state='matched'`;
  const intentId=randomUUID();
  await Promise.all([payload({action:"inbound.reply",id:inbound.id,body:"Synthetic reply.",intentId},staff),
    payload({action:"inbound.reply",id:inbound.id,body:"Synthetic reply.",intentId},staff)]);
  assert.equal((await sql`select id from crm.outbox where intent_key=${intentId}`).length,1);
  console.log("Verified retry-safe staff replies.");
} finally {
  await sql.end();
}
