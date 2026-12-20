import { Schema, model, type ClientSession } from "mongoose";
const Id=Schema.Types.ObjectId;
const movement=new Schema({
  tenantId:String, branchId:Id, productId:Id, actorId:Id, reference:String,
  orderId:Id, reservationId:Id, units:Number, reason:String, kind:String, previous:Number, quantity:Number, balance:Number
},{timestamps:true});
movement.index({tenantId:1,branchId:1,reference:1},{unique:true});
movement.index({tenantId:1,branchId:1,productId:1,createdAt:-1});
export const StockMovement=model("StockMovement",movement);

// quantity is the change to available stock. SOLD consumes an existing hold
// without deducting availability a second time. units counts the items sold.
export async function logHold(session:ClientSession, reservation:any, product:any, kind:"RESERVED"|"SOLD"|"RELEASED"|"EXPIRED"){
  if (!product || String(product.tenantId??"")!==String(reservation.tenantId??"") ||
      String(product.branchId??"")!==String(reservation.branchId??"")) throw new Error("STOCK_OWNER_CHANGED");
  const quantity=kind==="SOLD"?0:kind==="RESERVED"?-reservation.quantity:reservation.quantity;
  await StockMovement.create([{
    tenantId:product.tenantId,branchId:product.branchId,productId:product._id,reason:"Checkout "+kind.toLowerCase(),
    reservationId:reservation._id,orderId:reservation.orderId,actorId:kind==="EXPIRED"?null:reservation.customerId,
    reference:"hold:"+reservation._id+":"+kind,kind,units:reservation.quantity,quantity,previous:product.stock-quantity,balance:product.stock
  }],{session});
}
