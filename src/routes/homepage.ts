import { Router } from "express";
import { Schema, model, type ClientSession } from "mongoose";
import { Banner, Branch, Product, Restaurant, publishedProduct } from "../models.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { ensure, integer, oid, operation, text, timestamp } from "../lib/operations.js";
import { fail, ok } from "../lib/http.js";
import { normalizeServiceKey } from "../lib/serviceability.js";
import { homepageBuildIsSupported, homepageSectionIsVisible } from "../lib/homepageConfig.js";

const pageSchema=new Schema({
  tenantId:String,branchId:Schema.Types.ObjectId,version:Number,state:{type:String,default:"DRAFT"},
  components:[Schema.Types.Mixed], minBuild:Number, maxBuild:Number, startsAt:Date, endsAt:Date,
  author:Schema.Types.ObjectId, reviewer:Schema.Types.ObjectId, sourceVersion:Number,
  events:[{action:String,user:Schema.Types.ObjectId,at:Date}]
},{timestamps:true,optimisticConcurrency:true});
pageSchema.index({tenantId:1,branchId:1,version:1},{unique:true});
pageSchema.index({tenantId:1,branchId:1,state:1,version:-1});
const Page=model("HomepageVersion",pageSchema);
const path="/branches/:branchId/homepage";
function parseComponents(items:unknown) {
  ensure(Array.isArray(items) && items.length>0 && items.length<=40,"Provide 1 to 40 sections.");
  return items.map(item=>{
    const kind=text(item?.kind,40);
    ensure(["BANNERS","PRODUCTS","RESTAURANTS","INFO"].includes(kind),"Unsupported section type.");
    ensure(item?.visible===undefined || typeof item.visible==="boolean","Section visibility must be true or false.");
    const service=item?.service===undefined||item.service===null?"":normalizeServiceKey(item.service);
    ensure(!service || /^[A-Z0-9][A-Z0-9_]{1,39}$/.test(service),"Invalid section service.");
    const startsAt=item?.startsAt?timestamp(item.startsAt):null;
    const endsAt=item?.endsAt?timestamp(item.endsAt):null;
    ensure(!startsAt||!endsAt||startsAt<endsAt,"Invalid section publishing window.");
    const ids=kind==="INFO"?[]:item.ids;
    ensure(Array.isArray(ids) && ids.length<=40 && (kind==="INFO" || ids.length>0) && new Set(ids).size===ids.length,"Invalid section references.");
    return {kind,title:item?.title===undefined?"":text(item.title),ids:ids.map(id=>String(oid(id))),body:kind==="INFO"?text(item.body,600):undefined,
      ...(service?{service}:{}),visible:item?.visible!==false,layout:item?.layout===undefined?"HORIZONTAL":text(item.layout,30),startsAt,endsAt};
  });
}
async function resolveSections(tenantId:string,branchId:string,items:any[],session?:ClientSession) {
  const result=[];
  for(const item of items) {
    if(item.kind==="INFO"){result.push(item);continue;}
    const filter={_id:{$in:item.ids},tenantId};
    const branch={$or:[{branchId},{branchId:null}]};
    const docs = item.kind==="BANNERS"
      ? await Banner.find({...filter,active:true,$or:[{endsAt:null},{endsAt:{$gt:new Date()}}]},"_id").session(session??null).lean()
      : item.kind==="PRODUCTS"
        ? await Product.find({...filter,...branch,...publishedProduct(),stock:{$gt:0}},"_id").session(session??null).lean()
        : await Restaurant.find({...filter,...branch,status:"ACTIVE"},"_id").session(session??null).lean();
    const valid=new Set(docs.map(d=>String(d._id)));
    const ids=item.ids.filter((id:string)=>valid.has(id));
    if (session) ensure(ids.length===item.ids.length,"A section references unavailable content.",409);
    if (ids.length) result.push({...item,ids});
  }
  return result;
}
operation("get",path,"homepage.read",async ({tenantId,branchId,session})=>
  Page.find({tenantId,branchId}).sort({version:-1}).limit(50).session(session));
operation("post",path,"homepage.edit",async ({tenantId,branchId,body,actor,session})=>{
  const latest=await Page.findOne({tenantId,branchId}).sort({version:-1}).session(session);
  ensure((latest?.version??0)===integer(body.baseVersion,0),"Another editor saved a newer revision.",409);
  const source=body.sourceVersion ? await Page.findOne({tenantId,branchId,version:integer(body.sourceVersion)}).session(session):null;
  if(body.sourceVersion) ensure(source,"Source version not found.",404);
  const components=parseComponents(body.components??source?.components);
  const [page]=await Page.create([{tenantId,branchId,author:actor._id,components,version:(latest?.version??0)+1,
    minBuild:integer(body.minBuild??source?.minBuild??0,0),
    maxBuild:body.maxBuild===undefined?(source?.maxBuild??null):body.maxBuild===null?null:integer(body.maxBuild,0),
    sourceVersion:source?.version,events:[{action:"DRAFT",user:actor._id,at:new Date()}]}],{session});
  ensure(page.maxBuild==null||page.maxBuild>=(page.minBuild??0),"Maximum app build must be at least the minimum build.");
  return page;
});
operation("get",path+"/:id/preview","homepage.read",async ({tenantId,branchId,params,session})=>{
  const page=await Page.findOne({_id:oid(params.id),tenantId,branchId}).session(session);
  ensure(page,"Page not found.",404);
  return {schemaVersion:1,version:page.version,minBuild:page.minBuild,
    components:await resolveSections(tenantId,branchId!,page.components,session)};
});
operation("post",path+"/:id/submit","homepage.edit",async ({tenantId,branchId,params,actor,session})=>{
  const page=await Page.findOne({_id:oid(params.id),tenantId,branchId,state:"DRAFT"}).session(session);
  ensure(page,"Draft not available.",409);
  await resolveSections(tenantId,branchId!,page.components,session);
  page.state="SUBMITTED";
  page.events.push({action:page.state,user:actor._id,at:new Date()});
  return page.save({session});
});
operation("post",path+"/:id/review","super",async ({tenantId,branchId,params,body,actor,session})=>{
  const page=await Page.findOne({_id:oid(params.id),tenantId,branchId}).session(session);
  ensure(page,"Page not found.",404);
  const state=text(body.state);
  const allowed:Record<string,string[]>={SUBMITTED:["APPROVED","REJECTED"],APPROVED:["PUBLISHED"],PUBLISHED:["WITHDRAWN"]};
  ensure(allowed[page.state]?.includes(state),"Invalid publishing transition.",409);
  if(state==="PUBLISHED"){
    ensure(!await Page.exists({tenantId,branchId,state:"PUBLISHED",version:{$gt:page.version}}).session(session),"Restore as a new draft.",409);
    await resolveSections(tenantId,branchId!,page.components,session);
    page.startsAt=body.startsAt?timestamp(body.startsAt):new Date();
    page.endsAt=body.endsAt?timestamp(body.endsAt):null;
    ensure(!page.endsAt || page.endsAt>page.startsAt,"Invalid publishing window.");
  }
  if(state==="PUBLISHED" || state==="WITHDRAWN"){
    await Branch.updateOne({tenantId,_id:branchId},{$inc:{homepageRevision:1}},{session});
  }
  page.reviewer=actor._id;
  page.state=state;
  page.events.push({action:state,user:actor._id,at:new Date()});
  return page.save({session});
});

export const homepage = Router();
homepage.get("/",async (req,res)=>{
  const scope=currentTenantScope(), branchId=scope?.branchIds[0];
  const build=Number(req.query.build??0);
  const service=String(req.query.service??"").trim()?normalizeServiceKey(req.query.service):null;
  if (!scope?.tenantId || !branchId || !Number.isSafeInteger(build) || build<0 || (service&&!/^[A-Z0-9][A-Z0-9_]{1,39}$/.test(service))) return res.status(400).json(fail("INVALID_SCOPE","Select a branch, service and valid app build."));
  try {
    const now=new Date();
    const page=await Page.findOne({tenantId:scope.tenantId,branchId,state:"PUBLISHED",startsAt:{$lte:now},minBuild:{$lte:build},
      $and:[{$or:[{maxBuild:null},{maxBuild:{$exists:false}},{maxBuild:{$gte:build}}]}],
      $or:[{endsAt:null},{endsAt:{$gt:now}}]}).sort({version:-1}).lean();
    const compatible=page && homepageBuildIsSupported(build,Number(page.minBuild??0),page.maxBuild==null?null:Number(page.maxBuild));
    const sections=(compatible?page.components:[]).filter((component:any)=>homepageSectionIsVisible(component,service,now));
    const components=compatible?await resolveSections(scope.tenantId,branchId,sections):[];
    res.set("Cache-Control","private, no-store").json(ok({schemaVersion:1,version:compatible?page.version:null,components}));
  } catch {res.status(503).json(fail("HOMEPAGE_UNAVAILABLE","Unable to load the homepage."));}
});
