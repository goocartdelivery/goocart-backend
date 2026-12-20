import { termExpired } from "../lib/subscription.js";
import { Schema, model, Types } from "mongoose";
import { Branch, Role, Session, SubscriptionPlan, Tenant, User } from "../models.js";
import { ensure, grants, integer, oid, operation, text, timestamp } from "../lib/operations.js";

const application = new Schema({
  tenantId: { type: String, required: true, unique: true }, revision: { type: Number, default: 0 },
  state: { type: String, default: "DRAFT" },
  owner: String, contact: String, registeredAddress: String, businessType: String, registration: String,
  requiredDocuments: [String], agreedAt: Date, lastUpload: Date,
  history: [{ state: String, actor: Schema.Types.ObjectId, reason: String, at: Date }]
}, { timestamps: true });
const Application = model("FranchiseApplication",application);
const document = new Schema({
  tenantId: {type: String, required: true}, kind: String, version: Number, mime: String,
  bytes: { type: Buffer, select: false }, state: { type: String, default: "SUBMITTED" },
  submittedBy: Schema.Types.ObjectId, reviewedBy: Schema.Types.ObjectId, reviewedAt: Date, notes: String, expiresAt: Date
}, { timestamps: true });
document.index({tenantId:1,kind:1,version:1},{unique:true});
const Document = model("FranchiseDocument",document);
const renewal = new Schema({
  tenantId: String, reference: String, plan: Schema.Types.Mixed, actor: Schema.Types.ObjectId,
  startsAt: Date, endsAt: Date, graceEndsAt:Date, invoice:Schema.Types.Mixed,
  receipts:[{reference:String,amountPaise:Number,at:Date,actor:Schema.Types.ObjectId}]
},{timestamps:true,optimisticConcurrency:true});
renewal.index({tenantId:1,"receipts.reference":1},{unique:true,partialFilterExpression:{"receipts.reference":{$type:"string"}}});
renewal.index({tenantId:1,reference:1},{unique:true});
const Renewal = model("SubscriptionTerm",renewal);
const alert = new Schema({tenantId:String,kind:String,dueAt:Date,reference:String},{timestamps:true});
alert.index({tenantId:1,kind:1,reference:1,dueAt:1},{unique:true});
const Alert = model("BusinessReminder",alert);

const transitions: Record<string,string[]> = {
  DRAFT:["SUBMITTED"], SUBMITTED:["PENDING_VERIFICATION","REJECTED"],
  PENDING_VERIFICATION:["DOCUMENTS_REQUIRED","APPROVED","REJECTED"],
  DOCUMENTS_REQUIRED:["SUBMITTED"], REJECTED:["SUBMITTED"],
  APPROVED:["ACTIVE","CLOSED"], ACTIVE:["SUSPENDED","CLOSED"], SUSPENDED:["ACTIVE","CLOSED"], CLOSED:[]
};
operation("get","/application","franchise.read",async ({tenantId,session}) =>
  Application.findOne({tenantId}).session(session).lean());
operation("post","/application","franchise.edit",async ({tenantId,session,tenant,actor,body,isSuper}) => {
  let app = await Application.findOne({tenantId}).session(session);
  if (!app) {
    ensure(isSuper && tenant.status === "PENDING","Start onboarding from a pending franchise.",409);
    app = new Application({tenantId});
    await Tenant.updateOne({tenantId,status:"PENDING"},{$set:{managedOnboarding:true}},{session});
  }
  ensure(integer(body.revision,0) === app.revision,"Reload the current application.",409);
  const next = text(body.state,32);
  const editable = ["DRAFT","REJECTED","DOCUMENTS_REQUIRED"].includes(app.state);
  ensure((editable && next === app.state) || transitions[app.state]?.includes(next),"Invalid application transition.",409);
  if (editable) {
    for (const key of ["owner","contact","registeredAddress","businessType","registration"] as const)
      if (body[key] !== undefined) app[key] = text(body[key],300);
    if (body.requiredDocuments !== undefined) {
      ensure(isSuper && Array.isArray(body.requiredDocuments) && body.requiredDocuments.length <= 30,"Only Super Admin sets document requirements.",403);
      app.requiredDocuments = Array.from(new Set<string>(body.requiredDocuments.map((v:unknown)=>text(v,60))));
    }
    if (next === "SUBMITTED") {
      ensure(app.owner && app.contact && app.registeredAddress && app.businessType && body.agree === true,"Complete business details and accept the agreement.");
      app.agreedAt = new Date();
    }
  } else ensure(isSuper,"Super Admin review required.",403);
  if (["APPROVED","ACTIVE"].includes(next)) {
    for (const kind of app.requiredDocuments) {
      const latest = await Document.findOne({tenantId,kind}).sort({version:-1}).session(session);
      ensure(latest?.state === "APPROVED" && (!latest.expiresAt || latest.expiresAt > new Date()),"A required document needs approval.",409);
    }
  }
  if (next === "ACTIVE") {
    ensure(await User.exists({tenantId,role:"FRANCHISE_ADMIN",status:"ACTIVE"}).session(session),"Assign a franchise administrator.",409);
    const plan = await SubscriptionPlan.findOne({_id:tenant.planId,active:true}).session(session);
    ensure(plan && tenant.services.every((s:string)=>plan.services.includes(s)) && ["TRIAL","ACTIVE"].includes(tenant.subscriptionStatus) &&
      !termExpired(tenant),"Assign an eligible plan.",409);
  }
  if (["ACTIVE","SUSPENDED","CLOSED"].includes(next)) {
    await Tenant.updateOne({tenantId},{$set:{status:next === "CLOSED" ? "ARCHIVED" : next,archivedAt:next === "CLOSED"?new Date():null}},{session});
  }
  const reason = ["REJECTED","DOCUMENTS_REQUIRED","SUSPENDED","CLOSED"].includes(next) ? text(body.reason,500) : "";
  app.history.push({state:next,actor:actor._id,reason,at:new Date()});
  app.state = next;
  app.revision++;
  return app.save({session});
});

operation("get","/documents","documents.read",async ({tenantId,session})=>Document.find({tenantId}).sort({createdAt:-1}).limit(200).session(session));
operation("post","/documents","documents.submit",async ({tenantId,actor,body,session})=>{
  const kind = text(body.kind,60);
  const app = await Application.findOne({tenantId}).session(session);
  ensure(app?.requiredDocuments.includes(kind) && !["CLOSED","APPROVED"].includes(app.state),"Document is not requested.",409);
  const bytes = Buffer.from(text(body.base64,5600000),"base64");
  const mime = bytes.subarray(0,5).toString() === "%PDF-" ? "application/pdf" :
    bytes.subarray(0,3).toString("hex") === "ffd8ff" ? "image/jpeg" :
    bytes.subarray(0,8).toString("hex") === "89504e470d0a1a0a" ? "image/png" : null;
  ensure(mime && bytes.length <= 4*1024*1024 && bytes.toString("base64") === body.base64,"Use a PDF, JPEG or PNG up to 4 MiB.");
  const latest = await Document.findOne({tenantId,kind}).sort({version:-1}).session(session);
  const expiresAt = body.expiresAt ? timestamp(body.expiresAt) : null;
  ensure(!expiresAt || expiresAt > new Date(),"Document already expired.");
  // Serialize a replacement with the reviewer approving the current version.
  await Application.updateOne({tenantId},{$set:{lastUpload:new Date()}},{session});
  const [doc] = await Document.create([{tenantId,kind,version:(latest?.version ?? 0)+1,mime,bytes,submittedBy:actor._id,expiresAt}],{session});
  return {_id:doc._id,version:doc.version,state:doc.state};
});
operation("get","/documents/:id/download","documents.read",async ({tenantId,params,session})=>{
  const doc = await Document.findOne({tenantId,_id:oid(params.id)}).select("+bytes").session(session);
  ensure(doc?.bytes,"Document not found.",404);
  return {mime:doc.mime,base64:doc.bytes.toString("base64")};
});
operation("post","/documents/:id/review","super",async ({tenantId,actor,params,body,session})=>{
  const state = text(body.state);
  ensure(["APPROVED","REJECTED","RESUBMISSION_REQUIRED"].includes(state),"Invalid review decision.");
  const doc = await Document.findOneAndUpdate({tenantId,_id:oid(params.id),state:"SUBMITTED"},
    {$set:{state,notes:text(body.notes,500),reviewedBy:actor._id,reviewedAt:new Date()}},{session,new:true});
  ensure(doc,"Document already reviewed or unavailable.",409);
  return doc;
});
operation("get","/roles","super",async ({tenantId,session})=>({grants,roles:await Role.find({tenantId}).session(session)}));
operation("post","/roles","super",async ({tenantId,body,session})=>{
  ensure(Array.isArray(body.permissions) && body.permissions.every((p:unknown)=>typeof p==="string" && grants.includes(p)) && typeof body.active === "boolean","Check permission names and active state.");
  const values = {label:text(body.label,80),permissions:[...new Set(body.permissions)],active:body.active};
  if (!body.id) return (await Role.create([{_id:new Types.ObjectId().toString(),tenantId,...values}],{session}))[0];
  const id=String(oid(body.id));
  const role=await Role.findOneAndUpdate({tenantId,_id:id},{$set:values},{new:true,session});
  ensure(role,"Role not found.",404);
  const users=await User.distinct("_id",{tenantId,operationsRole:id}).session(session);
  await Session.updateMany({userId:{$in:users},revokedAt:null},{$set:{revokedAt:new Date()}},{session});
  return role;
});
operation("post","/staff/:id/role","super",async ({tenantId,body,params,session})=>{
  const role=await Role.findOne({tenantId,_id:String(oid(body.roleId)),active:true}).session(session);
  ensure(role,"Role not found.",404);
  const staff=await User.findOneAndUpdate({tenantId,_id:oid(params.id),role:{$in:["BRANCH_ADMIN","FRANCHISE_ADMIN"]}},
    {$set:{operationsRole:role._id}},{new:true,session}).select("_id role operationsRole");
  ensure(staff,"Staff member not found.",404);
  await Session.updateMany({userId:staff._id,revokedAt:null},{$set:{revokedAt:new Date()}},{session});
  return staff;
});
operation("get","/subscriptions","franchise.read",async ({tenantId,tenant,session})=>({
  status:tenant.subscriptionStatus,endsAt:tenant.subscriptionEndsAt,graceEndsAt:tenant.subscriptionGraceEndsAt,history:tenant.subscriptionHistory,
  terms:await Renewal.find({tenantId}).sort({endsAt:-1}).limit(100).session(session),
  reminders:await Alert.find({tenantId}).sort({dueAt:-1}).limit(100).session(session)
}));
operation("post","/subscriptions","super",async ({tenantId,tenant,session,actor,body})=>{
  const plan=await SubscriptionPlan.findOne({_id:oid(body.planId),active:true}).session(session).lean();
  ensure(plan && tenant.services.every((s:string)=>plan.services.includes(s)),"Plan does not include enabled services.");
  if (plan.maxBranches != null) ensure(await Branch.countDocuments({tenantId}).session(session)<=plan.maxBranches,"Plan branch limit exceeded.",409);
  if (plan.maxVendors != null) ensure(await User.countDocuments({tenantId,role:"VENDOR_OWNER"}).session(session)<=plan.maxVendors,"Plan vendor limit exceeded.",409);
  const endsAt=timestamp(body.endsAt);
  const startsAt=tenant.subscriptionEndsAt && tenant.subscriptionEndsAt > new Date() ? tenant.subscriptionEndsAt : new Date();
  ensure(endsAt>startsAt,"Renewal must extend the existing term.");
  ensure(startsAt <= new Date() || String(plan._id)===String(tenant.planId),"Future plan changes require the existing term to end.",409);
  const graceEndsAt=body.graceEndsAt?timestamp(body.graceEndsAt):null;
  ensure(!graceEndsAt || graceEndsAt>endsAt,"Grace must end after the paid term.");
  const reference=text(body.reference);
  let invoice;
  if(body.invoice) {
    ensure(plan.currency==="INR","Invoice tracking currently supports INR plans.");
    const fee=Number(plan.price)*100;
    ensure(Math.abs(fee-Math.round(fee))<0.000001,"Check the precision of the plan price.");
    const planPaise=integer(Math.round(fee),0);
    const onboardingPaise=integer(body.invoice.onboardingPaise,0);
    const taxPaise=integer(body.invoice.taxPaise,0);
    const amountPaise=integer(planPaise+onboardingPaise+taxPaise,0);
    invoice={reference,currency:"INR",planPaise,onboardingPaise,taxPaise,amountPaise,paidPaise:0,dueAt:timestamp(body.invoice.dueAt),
      state:amountPaise?"DUE":"PAID",issuedAt:new Date()};
  }
  const [term]=await Renewal.create([{tenantId,plan,actor:actor._id,reference,startsAt,endsAt,graceEndsAt,invoice}],{session});
  await Tenant.updateOne({tenantId},{$set:{planId:plan._id,plan:plan.code,subscriptionStartsAt:tenant.subscriptionStartsAt ?? startsAt,subscriptionEndsAt:endsAt,subscriptionGraceEndsAt:graceEndsAt,subscriptionStatus:"ACTIVE"}},{session});
  return term;
});

operation("post","/subscriptions/:id/receipts","super",async ({tenantId,params,body,session,actor})=>{
  const term=await Renewal.findOne({_id:oid(params.id),tenantId}).session(session);
  ensure(term?.invoice,"Invoice not found.",404);
  const reference=text(body.reference);
  const amountPaise=integer(body.amountPaise);
  ensure(!term.receipts.some(p=>p.reference===reference),"Duplicate payment reference.",409);
  const invoice=term.invoice;
  ensure(amountPaise<=invoice.amountPaise-invoice.paidPaise,"Payment exceeds the amount due.",409);
  const paidPaise=invoice.paidPaise+amountPaise;
  term.invoice={...invoice,paidPaise,state:paidPaise===invoice.amountPaise?"PAID":"PARTIAL"};
  term.receipts.push({actor:actor._id,reference,amountPaise,at:new Date()});
  return term.save({session});
});
operation("post","/subscriptions/status","super",async ({tenantId,tenant,body,session,actor})=>{
  const target=text(body.status);
  const allowed:Record<string,string[]>={TRIAL:["SUSPENDED","CANCELLED"],ACTIVE:["SUSPENDED","CANCELLED"],SUSPENDED:["ACTIVE","CANCELLED"],PAST_DUE:["CANCELLED"]};
  ensure(allowed[tenant.subscriptionStatus]?.includes(target),"Invalid subscription transition.",409);
  if(target==="ACTIVE") {
    ensure(!termExpired(tenant) && await SubscriptionPlan.exists({_id:tenant.planId,active:true}).session(session),"Renew or activate the plan first.",409);
  }
  const changed=await Tenant.updateOne({tenantId,subscriptionStatus:tenant.subscriptionStatus},
    {$set:{subscriptionStatus:target},$push:{subscriptionHistory:{previous:tenant.subscriptionStatus,status:target,reason:text(body.reason,500),actor:actor._id,at:new Date()}}},{session});
  ensure(changed.modifiedCount,"Reload the subscription.",409);
  return {status:target};
});

// Durable reminders only. No automated charge or external notification.
export async function processTerms(now=new Date()) {
  const horizon=new Date(now.getTime()+Number(process.env.GOOCART_REMINDER_DAYS || 7)*86400000);
  for await (const t of Tenant.find({subscriptionStatus:{$in:["TRIAL","ACTIVE"]},subscriptionEndsAt:{$ne:null,$lte:horizon}}).cursor()) {
    const expired=termExpired(t,now);
    const key={tenantId:t.tenantId,kind:expired?"EXPIRED":t.subscriptionEndsAt!<=now?"GRACE":"RENEWAL_DUE",reference:String(t._id),dueAt:t.subscriptionEndsAt};
    await Alert.updateOne(key,{$setOnInsert:key},{upsert:true});
    if (expired) await Tenant.updateOne({_id:t._id,subscriptionEndsAt:t.subscriptionEndsAt,subscriptionGraceEndsAt:t.subscriptionGraceEndsAt??null,subscriptionStatus:t.subscriptionStatus},{$set:{subscriptionStatus:"PAST_DUE"}});
  }
  for await (const doc of Document.find({state:"APPROVED",expiresAt:{$ne:null,$lte:horizon}}).cursor()) {
    const key={tenantId:doc.tenantId,kind:"DOCUMENT_EXPIRY",reference:String(doc._id),dueAt:doc.expiresAt};
    await Alert.updateOne(key,{$setOnInsert:key},{upsert:true});
    if (doc.expiresAt!<=now) await Document.updateOne({_id:doc._id,state:"APPROVED"},{$set:{state:"EXPIRED"}});
  }
}
