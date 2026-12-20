import { Schema,model } from "mongoose";
import { exception } from "../lib/reconciliation.js";
import { Order,ServiceOrder,Branch } from "../models.js";
import { Balance,posting,paise } from "./financeOperations.js";
import { operation,integer,text,ensure,oid,timestamp } from "../lib/operations.js";
import { normalizeServiceKey } from "../lib/serviceability.js";

const Id=Schema.Types.ObjectId;
const agreement=new Schema({
  tenantId:String,branchId:Id,service:String,basis:String,startsAt:Date,endsAt:Date,
  minimum:Number,maximum:Number,tiers:[{from:Number,rateBps:Number,fixedPaise:Number}],author:Id
},{timestamps:true});
agreement.index({tenantId:1,branchId:1,service:1,startsAt:1},{unique:true});
const Agreement=model("FranchiseCommissionAgreement",agreement);

function terms(body:Record<string,any>){
  const basis=text(body.basis);
  ensure(["ITEMS","DELIVERY","FARE","NET_ITEMS"].includes(basis),"Choose the commission basis.");
  const minimum=integer(body.minimum??0,0);
  const maximum=body.maximum==null?null:integer(body.maximum,minimum);
  ensure(Array.isArray(body.tiers) && body.tiers.length && body.tiers.length<=50,"Enter commission tiers.");
  let last=-1;
  const tiers=body.tiers.map((row:any,index:number)=>{
    const from=integer(row?.from,0);
    ensure(from>last && (index!==0 || from===0),"Tiers must start at zero and strictly increase.");
    last=from;
    return {from,rateBps:integer(row.rateBps,0,10000),fixedPaise:integer(row.fixedPaise,0)};
  });
  return {basis,minimum,maximum,tiers};
}

export function calculateShare(config:Record<string,any>,base:number) {
  const rule=terms(config);
  integer(base,0);
  const tier=rule.tiers.filter(t=>t.from<=base).at(-1)!;
  const proportional=Number((BigInt(base)*BigInt(tier.rateBps)+5000n)/10000n);
  const share=integer(proportional+tier.fixedPaise,0);
  const amountPaise=Math.min(rule.maximum??Number.MAX_SAFE_INTEGER,Math.max(share,rule.minimum));
  ensure(amountPaise<=base,"The agreement exceeds the selected calculation basis.");
  return {base,amountPaise,tier,basis:rule.basis};
}
operation("post","/finance/commission-preview","super",async ({body})=>calculateShare(body,body.basePaise));
operation("get","/finance/agreements","finance.read",async ({tenantId,session})=>Agreement.find({tenantId}).sort({startsAt:-1}).limit(100).session(session));
operation("post","/finance/agreements","super",async ({tenantId,session,body,tenant,actor})=>{
  const service=normalizeServiceKey(text(body.service)), branchId=body.branchId?oid(body.branchId):null;
  if(branchId) ensure(await Branch.exists({_id:branchId,tenantId}).session(session),"Branch not found.",404);
  ensure(tenant.services.includes(service),"Service not enabled.");
  const startsAt=body.startsAt?timestamp(body.startsAt):new Date();
  const endsAt=body.endsAt?timestamp(body.endsAt):null;
  ensure(!endsAt||startsAt<endsAt,"Invalid effective dates.");
  const [row]=await Agreement.create([{tenantId,service,branchId,startsAt,endsAt,author:actor._id,...terms(body)}],{session});
  return row;
});

const statement=new Schema({tenantId:String,reference:String,author:Id,approver:Id,
  lines:[{orderId:Id,branchId:Id,agreement:Schema.Types.Mixed,calculation:Schema.Types.Mixed}],
  totalPaise:{type:Number,required:true},state:{type:String,default:"REQUESTED"},
  payouts:[{key:String,request:String,reason:String,actor:Id,at:Date,state:String,providerRef:String}],
  beneficiaryRef:String,paymentReference:String,reason:String,history:[{actor:Id,at:Date,state:String}]
},{timestamps:true,optimisticConcurrency:true});
statement.index({tenantId:1,reference:1},{unique:true});
statement.index({tenantId:1,paymentReference:1},{unique:true,partialFilterExpression:{paymentReference:{$type:"string"}}});
const Statement=model("FranchiseStatement",statement);

operation("get","/finance/statements","finance.read",async({tenantId,session})=>Statement.find({tenantId}).sort({createdAt:-1}).limit(100).session(session));
operation("post","/finance/statements","super",async({tenantId,session,actor,body})=>{
  ensure(Array.isArray(body.orderIds)&&body.orderIds.length && body.orderIds.length<=100 && new Set(body.orderIds).size===body.orderIds.length,"Choose distinct orders.");
  let totalPaise=0;
  const lines=[];
  const row=new Statement({tenantId,reference:text(body.reference),author:actor._id,beneficiaryRef:text(body.beneficiaryRef)});
  for(const id of body.orderIds){
    const orderId=oid(id);
    const filter={_id:orderId,tenantId,status:{$in:["DELIVERED","COMPLETED"]}};
    const order:any=await Order.findOne(filter).session(session).lean() ?? await ServiceOrder.findOne(filter).session(session).lean();
    ensure(order?.branchId,"Every order must be completed and assigned to a branch.",409);
    const balance=await Balance.findOneAndUpdate({orderId,tenantId,statementId:null,held:0,refunded:0,
      $or:[{method:"ONLINE"},{$expr:{$eq:["$gross","$deposited"]}}]},{$set:{statementId:row._id}},{session});
    ensure(balance,"Record each order and clear cash and other financial obligations first.",409);
    const agreements=await Agreement.find({tenantId,service:normalizeServiceKey(order.service??"FOOD"),
      branchId:{$in:[null,order.branchId]},startsAt:{$lte:order.createdAt},$or:[{endsAt:null},{endsAt:{$gt:order.createdAt}}]})
      .sort({startsAt:-1}).session(session).lean();
    const agreement=agreements.find(a=>a.branchId)??agreements[0];
    ensure(agreement,"No commercial agreement was configured for the order date.",409);
    const bill=order.bill??order.details?.bill;
    const basis=agreement.basis==="FARE"?order.details?.fare:agreement.basis==="DELIVERY"?bill?.deliveryFee:
      agreement.basis==="NET_ITEMS"?bill?.itemTotal-(bill?.couponDiscount??0)-(bill?.restaurantDiscount??0):bill?.itemTotal;
    const calculation=calculateShare(agreement,basis===0?0:paise(basis));
    lines.push({orderId,branchId:order.branchId,agreement,calculation});
    totalPaise=integer(totalPaise+calculation.amountPaise,0);
  }
  ensure(totalPaise,"Zero amount statement.");
  row.set({totalPaise,lines,history:[{actor:actor._id,at:new Date(),state:"REQUESTED"}]});
  return row.save({session});
});
operation("post","/finance/statements/:id/review","super",async({tenantId,session,params,actor,body})=>{
  const row=await Statement.findOne({tenantId,_id:oid(params.id)}).session(session);
  ensure(row,"Statement not found.",404);
  const next=text(body.state);
  ensure((row.state==="REQUESTED"&&["APPROVED","REJECTED"].includes(next)) ||
    (row.state==="APPROVED"&&["REJECTED","RECORDED"].includes(next)),"Invalid statement transition.",409);
  if(next==="APPROVED") row.approver=actor._id;
  if(next==="RECORDED") row.paymentReference=text(body.paymentReference);
  if(next==="REJECTED") row.reason=text(body.reason,500);
  for(const line of row.lines){
    const filter={tenantId,orderId:line.orderId,statementId:row._id};
    if(next==="REJECTED"){await Balance.updateOne(filter,{$unset:{statementId:1}},{session});continue;}
    const balance=await Balance.findOneAndUpdate({...filter,refunded:0,held:0},{$set:{statementState:next}},{session});
    ensure(balance,"Reconcile outstanding adjustments first.",409);
    if(next==="RECORDED" && line.calculation.amountPaise){
      await posting(balance,session,actor,"franchise:"+row._id+":"+line.orderId,"FRANCHISE_SHARE","PAYMENTS_RECORDED",line.calculation.amountPaise,"External franchise payment");
    }
  }
  row.state=next;
  row.history.push({actor:actor._id,at:new Date(),state:next});
  return row.save({session});
});

// Provider calls run outside database transactions. A timed-out submission is
// reconciled by the same key. Only an explicitly failed attempt can be retried.
export type PayoutInstruction = {
  key:string; beneficiaryRef:string; amountPaise:number; currency:"INR";
};
type Result = PayoutInstruction & {reference:string; state:"PROCESSING"|"SUCCESS"|"FAILED"};
export interface PayoutAdapter {
  submit(input:PayoutInstruction):Promise<Result>;
  lookup(key:string):Promise<Result|undefined>;
}
export class TestPayoutAdapter implements PayoutAdapter {
  private results=new Map<string,Result>();
  constructor(private readonly outcomes:Result["state"][]) {}
  async submit(input:PayoutInstruction){
    const previous=this.results.get(input.key);
    if(previous) return previous;
    const result={...input,reference:"qa-"+input.key,state:this.outcomes.shift()??"PROCESSING"};
    this.results.set(input.key,result);
    return result;
  }
  async lookup(key:string){return this.results.get(key);}
}
operation("post","/finance/statements/:id/payout","super",async({tenantId,session,params,actor,body})=>{
  const row=await Statement.findOne({tenantId,_id:oid(params.id)}).session(session);
  ensure(row,"Statement unavailable.",404);
  ensure(process.env.GOOCART_QA==="1" && process.env.NODE_ENV!=="production","Payout adapter is disabled. Keep the approved statement for manual recording.",409);
  const request=text(body.reference);
  const prior=row.payouts.find(p=>p.request===request);
  if(prior)return prior;
  ensure(["APPROVED","FAILED"].includes(row.state),"Approve the statement or reconcile the pending payout first.",409);
  if(row.state==="FAILED") ensure(body.retryOf===row.payouts.at(-1)?.key && body.reason,"Specify the failed attempt and retry reason.",409);
  for(const line of row.lines) {
    const guard=await Balance.updateOne({tenantId,orderId:line.orderId,statementId:row._id,held:0,refunded:0},{$set:{statementState:"QUEUED"}},{session});
    ensure(guard.matchedCount,"Resolve order adjustments before queuing a payout.",409);
  }
  row.payouts.push({key:row.id+"-"+(row.payouts.length+1),request,state:"QUEUED",actor:actor._id,
    reason:row.state==="FAILED"?text(body.reason,500):undefined,at:new Date()});
  row.state="QUEUED";
  row.history.push({state:"QUEUED",actor:actor._id,at:new Date()});
  await row.save({session});
  return row.payouts.at(-1);
});

// No live gateway is wired. Only the isolated QA harness can bind the test adapter.
export async function processTestPayouts(adapter:TestPayoutAdapter) {
  ensure(process.env.GOOCART_QA==="1" && process.env.NODE_ENV!=="production" &&
    adapter instanceof TestPayoutAdapter,"External payout execution disabled.",403);
  for await(const row of Statement.find({state:{$in:["QUEUED","PROCESSING"]}}).limit(100).cursor()){
    const attempt=row.payouts.at(-1)!;
    const filter={_id:row._id,tenantId:row.tenantId,"payouts.key":attempt.key};
    const input:PayoutInstruction={key:attempt.key!,amountPaise:row.totalPaise,beneficiaryRef:row.beneficiaryRef!,currency:"INR"};
    let result:Result|undefined;
    if(row.state==="QUEUED"){
      const claim=await Statement.updateOne({...filter,state:"QUEUED"},{$set:{state:"PROCESSING","payouts.$.state":"PROCESSING"},
        $push:{history:{state:"PROCESSING",at:new Date()}}});
      if(!claim.modifiedCount)continue;
      result=await adapter.submit(input);
    }else result=await adapter.lookup(input.key);
    if(!result || result.key!==input.key || result.amountPaise!==input.amountPaise || result.currency!==input.currency ||
        result.beneficiaryRef!==input.beneficiaryRef || !result.reference || (attempt.providerRef && attempt.providerRef!==result.reference)){
      await exception("payout:"+input.key,"Review unmatched payout confirmation",row.tenantId??undefined);
      continue;
    }
    const response=result;
    await Statement.db.transaction(async session=>{
      const current=await Statement.findOne({...filter,state:"PROCESSING"}).session(session);
      if(!current)return;
      const latest=current.payouts.at(-1)!;
      if(latest.key!==response.key || latest.state!=="PROCESSING")return;
      latest.providerRef=response.reference;
      latest.state=response.state;
      current.state=response.state==="SUCCESS"?"RECORDED":response.state;
      if(response.state==="SUCCESS"){
        current.paymentReference=response.reference;
        for(const line of current.lines) {
          const balance=await Balance.findOneAndUpdate({tenantId:current.tenantId,orderId:line.orderId,statementId:current._id},
            {$set:{statementState:"RECORDED"}},{session});
          ensure(balance,"Statement needs review.",409);
          if(balance.held || balance.refunded) await exception("payout-adjustment:"+response.key,"Reconcile post-approval adjustments",current.tenantId??undefined,session);
          if(line.calculation.amountPaise)await posting(balance,session,{system:true},"franchise:"+current.id+":"+line.orderId,
            "FRANCHISE_SHARE","PAYMENTS_RECORDED",line.calculation.amountPaise,"Test provider confirmation");
        }
      }
      if(response.state!=="PROCESSING")current.history.push({state:current.state,at:new Date()});
      await current.save({session});
    });
  }
}
