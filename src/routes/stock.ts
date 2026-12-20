import { Schema, model, type ClientSession } from "mongoose";
import { Branch, Product, Reservation } from "../models.js";
import { ensure, integer, oid, operation, text } from "../lib/operations.js";

const Id=Schema.Types.ObjectId;
import { StockMovement } from "../lib/stockMovement.js";

const transfer=new Schema({
  tenantId:String, reference:String, productId:Id, destinationProductId:Id, source:Id, destination:Id,
  sku:String, quantity:{type:Number,required:true}, received:{type:Number,default:0},
  damaged:{type:Number,default:0}, missing:{type:Number,default:0}, state:{type:String,default:"DRAFT"},
  history:[{actor:Id,state:String,at:Date,reference:String,reason:String}]
},{timestamps:true,optimisticConcurrency:true});
transfer.index({tenantId:1,reference:1},{unique:true});
const Transfer=model("StockTransfer",transfer);

async function adjust(tenantId:string,branchId:unknown,productId:unknown,actorId:unknown,quantity:number,kind:string,reference:string,reason:string,session:ClientSession) {
  const product=await Product.findOneAndUpdate({_id:productId,tenantId,branchId,stock:{$gte:Math.max(0,-quantity)}},
    {$inc:{stock:quantity}},{session,new:true});
  ensure(product && Number.isSafeInteger(product.stock),"Product unavailable or insufficient stock.",409);
  const [entry]=await StockMovement.create([{tenantId,branchId,productId,actorId,reference,kind,reason,quantity,previous:product.stock-quantity,balance:product.stock}],{session});
  return entry;
}
operation("post","/branches/:branchId/products/:id/listing","stock.adjust",async ({tenantId,branchId,params,session,body})=>{
  const sku=text(body.sku,64).toUpperCase();
  ensure(/^[A-Z0-9_.,/-]+$/.test(sku),"Invalid SKU.");
  const update:Record<string,unknown>={sku};
  if (body.barcode!=null) update.barcode=text(body.barcode,64);
  if (body.brand!=null) update.brand=text(body.brand,100);
  if (body.lowStock!=null) update.lowStock=integer(body.lowStock,0);
  const item=await Product.findOneAndUpdate({tenantId,branchId,_id:oid(params.id)},{$set:update},{session,new:true});
  ensure(item,"Product not found.",404);
  return item;
});
operation("post","/branches/:branchId/stock","stock.adjust",async ({tenantId,branchId,actor,session,body})=>{
  const quantity=integer(body.quantity,-1000000000,1000000000);
  ensure(quantity!==0,"Quantity cannot be zero.");
  const kind=text(body.kind);
  ensure(["ADJUSTMENT",...(quantity>0?["PURCHASE","RETURNED","OPENING_STOCK"]:["DAMAGED","EXPIRED"])].includes(kind),"Invalid stock movement.");
  return adjust(tenantId,branchId,oid(body.productId),actor._id,quantity,kind,"manual:"+text(body.reference),text(body.reason,300),session);
});
operation("get","/branches/:branchId/stock","stock.read",async ({tenantId,branchId,session,query})=>{
  const filter={tenantId,branchId,...(query.productId?{_id:oid(query.productId)}:{})};
  const items=await Product.find(filter).sort({_id:1}).limit(200).session(session).lean();
  const products=items.map(x=>x._id);
  const holds=await Reservation.find({productId:{$in:products},status:"RESERVED"}).session(session).lean();
  const movements=await StockMovement.find({tenantId,branchId,productId:{$in:products}}).sort({createdAt:-1}).limit(200).session(session);
  return {items:items.map(p=>{
    const reserved=holds.filter(r=>String(r.productId)===String(p._id)).reduce((n,r)=>n+r.quantity,0);
    return {...p,reserved,available:p.stock,physical:p.stock+reserved,low:p.lowStock!=null && p.stock<=p.lowStock};
  }),movements};
});
operation("get","/transfers","stock.read",async ({tenantId,session})=>Transfer.find({tenantId}).sort({createdAt:-1}).limit(200).session(session));
operation("post","/transfers","stock.transfer",async ({tenantId,actor,body,session})=>{
  const [src,dst]=[oid(body.productId),oid(body.destinationProductId)];
  const from=await Product.findOne({_id:src,tenantId}).session(session);
  const to=await Product.findOne({_id:dst,tenantId}).session(session);
  ensure(from?.branchId && to?.branchId && String(from.branchId)!==String(to.branchId) && from.sku && from.sku===to.sku &&
    from.unit===to.unit && from.service===to.service && String(from.vendorId)===String(to.vendorId),"Choose matching listings under the same owner in separate branches.",409);
  const quantity=integer(body.quantity);
  ensure(quantity<=from.stock,"Insufficient stock.",409);
  const [row]=await Transfer.create([{tenantId,reference:text(body.reference),productId:src,destinationProductId:dst,
    source:from.branchId,destination:to.branchId,quantity,sku:from.sku,history:[{actor:actor._id,state:"DRAFT",at:new Date()}]}],{session});
  return row;
});

const transitions:Record<string,string[]>={DRAFT:["REQUESTED","CANCELLED"],REQUESTED:["APPROVED","CANCELLED"],
  APPROVED:["DISPATCHED","CANCELLED"],DISPATCHED:["RECEIVE"],PARTIALLY_RECEIVED:["RECEIVE"],RECEIVED:["RECONCILED"]};
for (const action of ["REQUESTED","APPROVED","DISPATCHED","RECEIVE","RECONCILED","CANCELLED"]) {
  operation("post","/transfers/:id/"+action.toLowerCase(),["APPROVED","RECONCILED"].includes(action)?"stock.approve":"stock.transfer",
    async ({tenantId,actor,params,session,body})=>{
      const row=await Transfer.findOne({_id:oid(params.id),tenantId}).session(session);
      ensure(row && transitions[row.state]?.includes(action),"Transfer already processed or invalid transition.",409);
      const reference=text(body.reference);
      ensure(!row.history.some(h=>h.reference===reference),"Duplicate operation reference.",409);
      const reason=body.reason?text(body.reason,300):"";
      let state=action;
      const ref=String(row._id)+":"+reference;
      if (action==="DISPATCHED" || action==="RECEIVE") {
        const count=await Branch.countDocuments({tenantId,status:"ACTIVE",_id:{$in:[row.source,row.destination]}}).session(session);
        ensure(count===2,"Both branches must be active.",409);
        const source=await Product.findOne({tenantId,branchId:row.source,_id:row.productId,sku:row.sku}).session(session);
        const target=await Product.findOne({tenantId,branchId:row.destination,_id:row.destinationProductId,sku:row.sku}).session(session);
        ensure(source && target && source.unit===target.unit && source.service===target.service && String(source.vendorId)===String(target.vendorId),"Transfer listings changed.",409);
      }
      if (action==="DISPATCHED") await adjust(tenantId,row.source,row.productId,actor._id,-row.quantity,"TRANSFER_OUT",ref,reason,session);
      if (action==="RECEIVE") {
        const received=integer(body.received,0);
        const damaged=integer(body.damaged??0,0), missing=integer(body.missing??0,0);
        ensure(received+damaged+missing>0 && (!(damaged+missing)||reason),"Record a receipt and explain discrepancies.");
        row.received+=received; row.damaged+=damaged; row.missing+=missing;
        const total=row.received+row.damaged+row.missing;
        ensure(total<=row.quantity,"Receipt exceeds dispatched quantity.",409);
        if(received) await adjust(tenantId,row.destination,row.destinationProductId,actor._id,received,"TRANSFER_IN",ref,reason,session);
        state=total===row.quantity?"RECEIVED":"PARTIALLY_RECEIVED";
      }
      row.state=state;
      row.history.push({actor:actor._id,state,at:new Date(),reference,reason});
      return row.save({session});
    });
}
