import mongoose,{Schema,model,type ClientSession} from "mongoose";
import { ensure, integer, oid, operation, text, timestamp } from "../lib/operations.js";
import { Balance, posting } from "./financeOperations.js";
const Id=Schema.Types.ObjectId;
// Promotional credits are non-transferable and independent of gateway payments.
const schema=new Schema({
  tenantId:{type:String,required:true},customerId:Id,orderId:Id,branchId:Id,
  issuedBy:Id,kind:String,reference:String,issued:Number,remaining:{type:Number,min:0,required:true},expiresAt:Date,
  history:[{action:String,amount:Number,reference:String,reversalOf:String,at:Date,actor:Id}]
},{timestamps:true,optimisticConcurrency:true});
schema.index({tenantId:1,reference:1},{unique:true});
schema.index({tenantId:1,customerId:1,expiresAt:1});
const Credit=model("PromotionalCredit",schema);

operation("get","/finance/credits/:id","finance.read",async ({tenantId,session,params})=>{
  const credits=await Credit.find({tenantId,customerId:oid(params.id)}).session(session);
  const availablePaise=credits.filter(c=>!c.expiresAt||c.expiresAt>new Date()).reduce((sum,c)=>sum+c.remaining,0);
  return {availablePaise,credits};
});
operation("post","/finance/credits","super",async ({tenantId,session,actor,body})=>{
  const balance=await Balance.findOne({tenantId,orderId:oid(body.orderId)}).session(session);
  ensure(balance?.customerId,"Select a recorded customer order.",404);
  const kind=text(body.kind);
  ensure(["PROMOTION","CASHBACK","REFERRAL"].includes(kind),"Unsupported credit.");
  const amount=integer(body.amountPaise),reference=text(body.reference);
  const expiresAt=body.expiresAt?timestamp(body.expiresAt):null;
  ensure(!expiresAt || expiresAt>new Date(),"Credit already expired.");
  const [credit]=await Credit.create([{tenantId,customerId:balance.customerId,orderId:balance.orderId,branchId:balance.branchId,
    issuedBy:actor._id,kind,issued:amount,remaining:amount,expiresAt,reference,history:[{action:"ISSUE",amount,reference,at:new Date(),actor:actor._id}]}],{session});
  await posting(balance,session,actor,"credit:"+reference,"PROMOTIONS","CREDIT:"+credit.customerId,amount,text(body.reason,500));
  return credit;
});

async function consume(credit:any,session:ClientSession,actor:any,action:string,reference:string,amount:number,reason:string,reversalOf?:string) {
  ensure(action==="EXPIRE"||!credit.history.some((event:any)=>event.reference===reference),"Duplicate credit operation.",409);
  if(action==="REVERSE"){
    const debit=credit.history.find((event:any)=>event.reference===reversalOf && event.action==="DEBIT");
    ensure(debit && debit.amount===amount && !credit.history.some((event:any)=>event.reversalOf===reversalOf),"Select an unreversed debit for the same amount.",409);
    credit.remaining+=amount;
  }else{
    ensure(credit.remaining>=amount,"Insufficient credit.",409);
    credit.remaining-=amount;
  }
  const liability="CREDIT:"+credit.customerId;
  const offset=action==="EXPIRE"?"EXPIRED_PROMOTIONS":"PROMO_REDEMPTION";
  await posting(credit,session,actor,(action==="EXPIRE"?"expiration:":"credit:")+reference,action==="REVERSE"?offset:liability,action==="REVERSE"?liability:offset,amount,reason);
  credit.history.push({action,amount,reference,reversalOf,at:new Date(),actor:actor._id});
  return credit.save({session});
}
operation("post","/finance/credits/:id/adjust","super",async ({tenantId,session,params,actor,body})=>{
  const credit=await Credit.findOne({_id:oid(params.id),tenantId}).session(session);
  ensure(credit && (!credit.expiresAt||credit.expiresAt>new Date()),"Credit unavailable or expired.",409);
  const action=text(body.action);
  ensure(["DEBIT","REVERSE"].includes(action),"Invalid credit adjustment.");
  return consume(credit,session,actor,action,text(body.reference),integer(body.amountPaise),text(body.reason,500),
    action==="REVERSE"?text(body.reversalOf):undefined);
});
export async function expireCredits(now=new Date()) {
  const filter={remaining:{$gt:0},expiresAt:{$ne:null,$lte:now}};
  for await(const item of Credit.find(filter).limit(500).cursor()){
    await mongoose.connection.transaction(async session=>{
      const credit=await Credit.findOne({...filter,_id:item._id}).session(session);
      if(credit) await consume(credit,session,{_id:null,system:true},"EXPIRE","expiry:"+credit.id,credit.remaining,"Scheduled promotional credit expiry");
    });
  }
}
