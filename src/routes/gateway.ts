import { createHmac,timingSafeEqual } from "node:crypto";
import { type RequestHandler } from "express";
import mongoose,{Schema,model,type ClientSession} from "mongoose";
import { PaymentIntent } from "../models.js";
import { fail,ok } from "../lib/http.js";

const eventSchema=new Schema({
  _id:String,event:String,paymentId:String,orderId:String,refundId:String,
  intentId:Schema.Types.ObjectId,amountPaise:Number,result:String
},{timestamps:true});
export const GatewayEvent=model("GatewayEvent",eventSchema);

import { exception } from "../lib/reconciliation.js";
import { matchRefund } from "./financeOperations.js";

// Only a matching confirmation may finish a refund. Webhooks do not create customer orders.
export const razorpayWebhook:RequestHandler=async (req,res)=>{
  const secret=process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if(!secret) return res.status(503).json(fail("NOT_CONFIGURED","Webhook unavailable."));
  const signature=req.get("x-razorpay-signature")??"";
  const id=req.get("x-razorpay-event-id")??"";
  if(!Buffer.isBuffer(req.body)||!/^\w[\w.-]{0,199}$/.test(id)||!/^[0-9a-f]{64}$/i.test(signature)||
      !timingSafeEqual(createHmac("sha256",secret).update(req.body).digest(),Buffer.from(signature,"hex")))
    return res.status(400).json(fail("INVALID_EVENT","Invalid webhook."));
  let body;
  try { body=JSON.parse(req.body.toString("utf8")); } catch { return res.status(400).json(fail("INVALID_EVENT","Malformed event.")); }
  const event=body?.event;
  if(!["payment.captured","payment.failed","refund.processed","refund.failed"].includes(event)) return res.json(ok({ignored:true}));
  const refund=event.startsWith("refund.");
  const item=refund?body.payload?.refund?.entity:body.payload?.payment?.entity;
  const paymentId=refund?item?.payment_id:item?.id;
  if(typeof item?.id!=="string" || typeof paymentId!=="string" || (!refund && typeof item.order_id!=="string") ||
    item.status!==event.split(".")[1] || !Number.isSafeInteger(item.amount) || item.amount<=0 || item.currency!=="INR")
    return res.status(400).json(fail("INVALID_EVENT","Invalid payment details."));
  try{
    const result=await mongoose.connection.transaction(async session=>{
      if(await GatewayEvent.exists({_id:id}).session(session)) return "DUPLICATE";
      const intent=await PaymentIntent.findOne(refund?{razorpayPaymentId:paymentId}:{razorpayOrderId:item.order_id}).session(session);
      let outcome="REVIEW";
      if(refund && intent?.status==="COMPLETED" && intent.tenantId && await matchRefund(intent,item,session)) {
        outcome="MATCHED";
      } else if(intent && item.amount===intent.amountPaise && (!intent.razorpayPaymentId || intent.razorpayPaymentId===paymentId)){
        if(refund && (!intent.refundId || intent.refundId===item.id) && ["REFUND_PENDING","REFUND_REVIEW","REFUNDED"].includes(intent.status)){
          if(intent.status!=="REFUNDED"){
            await PaymentIntent.updateOne({_id:intent._id},{$set:{refundId:item.id,status:event==="refund.processed"?"REFUNDED":"REFUND_REVIEW"}},{session});
          }
          if(event==="refund.processed" || intent.status==="REFUNDED") outcome="MATCHED";
        } else if(!refund) {
          if(event==="payment.failed") outcome="RECORDED";
          else if(intent.razorpayPaymentId===paymentId && ["VERIFIED","COMPLETED","REFUNDED","REFUND_PENDING","REFUND_REVIEW"].includes(intent.status)) outcome="MATCHED";
          else if(intent.status==="PENDING") {
            // Callback may precede mobile verification. Preserve the charge for reconciliation.
            await PaymentIntent.updateOne({_id:intent._id,status:"PENDING"},{$set:{capturedAt:new Date(),razorpayPaymentId:paymentId},$unset:{cleanupAt:1}},{session});
            outcome="AWAITING_CHECKOUT";
          }
        }
      }
      const record={_id:id,event,paymentId,orderId:refund?undefined:item.order_id,refundId:refund?item.id:undefined,
        intentId:intent?._id,amountPaise:item.amount,result:outcome};
      await GatewayEvent.create([record],{session});
      if(outcome==="REVIEW") await exception("provider:"+id,"Unmatched payment or refund event",intent?.tenantId??undefined,session);
      return outcome;
    });
    return res.json(ok({result}));
  }catch(error:any){
    if(error?.code===11000 && await GatewayEvent.exists({_id:id}).catch(()=>false))return res.json(ok({result:"DUPLICATE"}));
    return res.status(503).json(fail("EVENT_RETRY","Unable to record event."));
  }
};

export async function reconcilePayments(now=new Date()) {
  for await(const payment of PaymentIntent.find({$or:[
    {status:"REFUND_REVIEW"},
    {status:"REFUND_PENDING",updatedAt:{$lte:new Date(now.getTime()-86400000)}},
    {status:{$in:["PENDING","VERIFIED"]},expiresAt:{$lte:now},razorpayPaymentId:{$ne:null}}
  ]}).cursor()){
    await exception("intent:"+payment._id+":"+payment.status,payment.status.startsWith("REFUND")?"Check provider refund":"Payment without completed checkout",payment.tenantId??undefined);
  }
}
