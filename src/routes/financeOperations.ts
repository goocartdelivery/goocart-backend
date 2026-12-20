import { Schema, model, type ClientSession } from "mongoose";
import { Order, ServiceOrder, PaymentIntent } from "../models.js";
import { ensure, integer, oid, operation, text } from "../lib/operations.js";
import { Exception, exception } from "../lib/reconciliation.js";

// Each journal row describes a balanced INR debit and credit for exactly the same amount.
const Id=Schema.Types.ObjectId;
const journal=new Schema({
  tenantId:{type:String,required:true,immutable:true}, reference:{type:String,required:true,immutable:true},
  branchId:{type:Id,immutable:true},actor:{type:Id,immutable:true},system:{type:Boolean,default:false,immutable:true},orderId:{type:Id,required:true,immutable:true},
  debit:{type:String,required:true,immutable:true},credit:{type:String,required:true,immutable:true},
  currency:{type:String,default:"INR",immutable:true},
  paise:{type:Number,required:true,min:1,validate:Number.isSafeInteger,immutable:true},
  reason:{type:String,required:true,immutable:true},at:{type:Date,default:Date.now,immutable:true}
},{versionKey:false});
journal.index({tenantId:1,reference:1},{unique:true});
journal.index({tenantId:1,orderId:1,at:-1});
journal.pre(/^(update|delete|findOneAnd|replace)/,function(){throw new Error("Use a reversing posting.");});
const Journal=model("FinanceJournal",journal);
const account=new Schema({
  statementId:Id,statementState:String,
  tenantId:String,branchId:Id,orderId:Id,partnerId:Id,customerId:Id,paymentId:String,method:String,
  gross:{type:Number,required:true},held:{type:Number,default:0},refunded:{type:Number,default:0},
  collected:{type:Number,default:0},deposited:{type:Number,default:0}
},{timestamps:true,optimisticConcurrency:true});
account.index({tenantId:1,orderId:1},{unique:true});
export const Balance=model("OrderBalance",account);

const request=new Schema({
  tenantId:String,orderId:Id,reference:String,kind:String,amount:{type:Number,required:true},reason:String,
  state:{type:String,default:"REQUESTED"},actor:Id,reviewer:Id,reviewedAt:Date,providerReference:String
},{timestamps:true,optimisticConcurrency:true});
request.index({tenantId:1,reference:1},{unique:true});
request.index({providerReference:1},{unique:true,partialFilterExpression:{providerReference:{$type:"string"}}});
const Request=model("FinanceRequest",request);

export function paise(amount:number){
  const value=amount*100;
  ensure(Number.isFinite(value) && Math.abs(value-Math.round(value))<0.000001,"Invalid monetary precision.");
  return integer(Math.round(value));
}

export async function posting(balance:any,session:ClientSession,actor:any,reference:string,debit:string,credit:string,amount:number,reason:string){
  ensure(debit!==credit,"Choose distinct ledger accounts.");
  const [entry]=await Journal.create([{tenantId:balance.tenantId,branchId:balance.branchId,orderId:balance.orderId,actor:actor._id,system:actor.system===true,
    reference,debit,credit,paise:integer(amount),reason}],{session});
  return entry;
}

operation("post","/finance/orders/:id/record","super",async ({tenantId,params,actor,session})=>{
  const filter={tenantId,_id:oid(params.id)};
  const order:any=await Order.findOne(filter).session(session).lean() ?? await ServiceOrder.findOne(filter).session(session).lean();
  ensure(order,"Order not found.",404);
  const gross=paise(order.bill?.total??order.total);
  const cod=order.paymentMethod==="COD";
  if(cod) ensure((order.status==="DELIVERED" || (order.service==="Bike Taxi" && order.status==="COMPLETED")) && order.partnerId,"Record cash only for a delivered order with a partner.",409);
  else {
    ensure(order.paymentStatus==="PAID" && order.razorpayPaymentId && await PaymentIntent.exists({
      tenantId,amountPaise:gross,resourceId:order._id,status:"COMPLETED",razorpayPaymentId:order.razorpayPaymentId,customerId:order.customerId
    }).session(session),"Order has no matched captured payment.",409);
  }
  const [balance]=await Balance.create([{tenantId,branchId:order.branchId,orderId:order._id,partnerId:order.partnerId,
    customerId:order.customerId,paymentId:order.razorpayPaymentId,gross,method:cod?"COD":"ONLINE"}],{session});
  await posting(balance,session,actor,"order:"+order._id,cod?"COD_EXPECTED":"GATEWAY_RECEIVABLE","ORDER_CLEARING",gross,"Order posted");
  return balance;
});
operation("post","/finance/orders/:id/requests","super",async ({tenantId,params,actor,session,body})=>{
  const orderId=oid(params.id);
  const balance=await Balance.findOne({tenantId,orderId}).session(session);
  ensure(balance,"Record the order first.",404);
  const amount=integer(body.amountPaise);
  const kind=text(body.kind), reference=text(body.reference), reason=text(body.reason,500);
  if(kind==="REFUND"){
    ensure(balance.method==="ONLINE" && balance.gross-balance.refunded-balance.held>=amount,"Exceeds refundable balance.",409);
    balance.held+=amount;
  } else if(kind==="DEPOSIT"){
    ensure(balance.method==="COD" && balance.collected-balance.deposited-balance.held>=amount,"Exceeds undeposited cash.",409);
    balance.held+=amount;
  } else {
    ensure(kind==="COLLECT" && balance.method==="COD" && balance.gross-balance.collected>=amount,"Invalid cash collection.",409);
    balance.collected+=amount;
    await posting(balance,session,actor,"collection:"+reference,"PARTNER_CASH:"+balance.partnerId,"COD_EXPECTED",amount,reason);
  }
  await balance.save({session});
  const [row]=await Request.create([{tenantId,orderId,kind,reference,amount,reason,actor:actor._id,state:kind==="COLLECT"?"POSTED":"REQUESTED"}],{session});
  return row;
});
operation("post","/finance/requests/:id/review","super",async ({tenantId,params,actor,session,body})=>{
  const row=await Request.findOne({tenantId,_id:oid(params.id),state:"REQUESTED"}).session(session);
  ensure(row,"Request already reviewed or unavailable.",409);
  const balance=await Balance.findOne({tenantId,orderId:row.orderId}).session(session);
  ensure(balance && balance.held>=row.amount,"Request needs reconciliation.",409);
  ensure(typeof body.approve==="boolean","Specify an approval decision.");
  row.reviewer=actor._id;
  row.reviewedAt=new Date();
  if (!body.approve) {
    row.state="REJECTED";
    balance.held-=row.amount;
  } else if(row.kind==="DEPOSIT"){
    row.state="POSTED";
    balance.held-=row.amount;
    balance.deposited+=row.amount;
    await posting(balance,session,actor,"deposit:"+row.reference,"DEPOSIT_VERIFIED","PARTNER_CASH:"+balance.partnerId,row.amount,row.reason!);
  } else {
    // Approval is not provider confirmation. Hold funds until an independently matched event arrives.
    row.state="APPROVED";
  }
  await balance.save({session});
  return row.save({session});
});

operation("get","/finance","finance.read",async ({tenantId,session,query})=>{
  const filter={tenantId,...(query.orderId?{orderId:oid(query.orderId)}:{})};
  const balances=await Balance.find(filter).sort({updatedAt:-1}).limit(100).session(session);
  const requests=await Request.find(filter).sort({createdAt:-1}).limit(100).session(session);
  const entries=await Journal.find(filter).sort({at:-1}).limit(200).session(session);
  const exceptions=await Exception.find({tenantId,state:"OPEN"}).limit(100).session(session);
  return {currency:"INR",unit:"paise",balances,requests,entries,exceptions};
});
operation("post","/finance/exceptions/:id/resolve","super",async({params,tenantId,session,actor,body})=>{
  const result=await Exception.findOneAndUpdate({tenantId,_id:oid(params.id),state:"OPEN"},
    {$set:{state:"RESOLVED",resolution:text(body.resolution,500),resolvedAt:new Date(),resolvedBy:actor._id}},{new:true,session});
  ensure(result,"Exception already reviewed or unavailable.",409);
  return result;
});

// Link externally initiated refunds without trusting an admin-supplied success status.
operation("post","/finance/requests/:id/link","super",async({params,tenantId,session,body})=>{
  const providerReference=text(body.providerReference,100);
  ensure(/^rfnd_[a-zA-Z0-9]+$/.test(providerReference),"Enter a valid provider refund reference.");
  const row=await Request.findOneAndUpdate({tenantId,_id:oid(params.id),kind:"REFUND",state:"APPROVED"},
    {$set:{providerReference,state:"PROCESSING"}},{session,new:true});
  ensure(row,"The request must be approved first.",409);
  const balance=await Balance.findOne({tenantId,orderId:row.orderId}).session(session);
  const event=await model("GatewayEvent").findOne({refundId:providerReference,event:"refund.processed",paymentId:balance?.paymentId,amountPaise:row.amount}).session(session);
  if(event && balance) {
    await matchRefund({tenantId,resourceId:row.orderId,razorpayPaymentId:balance.paymentId},
      {id:providerReference,payment_id:balance.paymentId,status:"processed",amount:row.amount},session);
    return Request.findById(row._id).session(session);
  }
  return row;
});

export async function matchRefund(intent:any,item:any,session:ClientSession){
  const row=await Request.findOne({tenantId:intent.tenantId,orderId:intent.resourceId,kind:"REFUND",providerReference:item.id,amount:item.amount}).session(session);
  if(!row) return false;
  if(row.state==="POSTED") return true;
  const balance=await Balance.findOne({tenantId:intent.tenantId,orderId:intent.resourceId,paymentId:item.payment_id}).session(session);
  if(!balance || row.state!=="PROCESSING" || balance.held<row.amount || balance.refunded+row.amount>balance.gross || item.status!=="processed")return false;
  balance.held-=row.amount;
  balance.refunded+=row.amount;
  if(balance.statementId) await exception("statement-adjustment:"+row._id,"Reconcile franchise share after refund",intent.tenantId,session);
  row.state="POSTED";
  await posting(balance,session,{_id:row.reviewer},"refund:"+row.reference,"ORDER_CLEARING","GATEWAY_RECEIVABLE",row.amount,row.reason!);
  await balance.save({session});
  await row.save({session});
  return true;
}

// The Admin has already made a payment outside the system. Record only the allocated amount.
export async function recordSettlement(kind:"vendor"|"partner",settlement:any,orders:any[],actor:any,session:ClientSession){
  for (const allocation of settlement.orderAllocations) {
    const order=orders.find(item=>String(item._id)===String(allocation.orderId));
    ensure(order && (order.tenantId??null)===(settlement.tenantId??null),"Order and settlement franchise differ.",409);
    if(!order.tenantId) continue; // Legacy accounts have no safe franchise owner to attribute.
    const owner=kind==="vendor"?settlement.vendorId:settlement.partnerId;
    const reference=[kind,settlement._id,order._id].join(":");
    await posting({tenantId:order.tenantId,branchId:order.branchId,orderId:order._id},session,actor,reference,
      kind.toUpperCase()+"_PAYABLE:"+owner,"PAYMENTS_RECORDED",paise(allocation.amount),"Manual settlement");
  }
}

// Compare independent postings and request reservations in the same snapshot.
// The cursor only bounds work per tick. Multiple servers converge on the
// same unique exception reference without correcting monetary history.
let lastChecked:import("mongoose").Types.ObjectId|undefined;
export async function reconcileAccounts(){
  const ids=await Balance.find(lastChecked?{_id:{$gt:lastChecked}}:{}).select("_id").sort({_id:1}).limit(100).lean();
  for(const { _id } of ids){
    await Balance.db.transaction(async session=>{
      const account=await Balance.findById(_id).session(session).lean();
      if(!account?.tenantId)return;
      const {tenantId,orderId,gross,method,collected,deposited,refunded,held}=account;
      const scope={tenantId,orderId};
      const entries=await Journal.find(scope).session(session).lean();
      const requests=await Request.find(scope).session(session).lean();
      const issues:string[]=[];
      const check=(valid:boolean,description:string)=>{if(!valid)issues.push(description);};
      const original=entries.find(e=>e.reference==="order:"+orderId);
      check(original?.paise===gross && original.credit==="ORDER_CLEARING","missing or incorrect gross posting");
      check(entries.every(e=>e.currency==="INR" && e.debit!==e.credit && Number.isSafeInteger(e.paise) && e.paise>0),"invalid journal entry");
      const pending=requests.filter(r=>["REQUESTED","APPROVED","PROCESSING"].includes(r.state)).reduce((total,r)=>total+r.amount,0);
      check(pending===held,"unmatched request holds");
      const sum=(prefix:string)=>entries.filter(e=>e.reference?.startsWith(prefix)).reduce((n,e)=>n+e.paise,0);
      if(method==="COD"){
        check(collected<=gross && deposited+held<=collected && deposited>=0 && refunded===0,"invalid COD balance");
        check(sum("collection:")===collected && sum("deposit:")===deposited,"cash receipt mismatch");
      }else{
        check(refunded>=0 && refunded+held<=gross && sum("refund:")===refunded,"refund balance mismatch");
        check(Boolean(await PaymentIntent.exists({tenantId,resourceId:orderId,status:"COMPLETED",amountPaise:gross,razorpayPaymentId:account.paymentId}).session(session)),"missing verified payment");
      }
      for (const issue of issues) await exception("balance:"+_id+":"+issue,issue,tenantId,session);
    });
    lastChecked=_id;
  }
  if(ids.length<100)lastChecked=undefined;
}
