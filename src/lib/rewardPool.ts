import mongoose,{ Schema,model,type ClientSession } from "mongoose";
import { Banner, Order } from "../models.js";
import { ensure, integer, oid, operation, text, timestamp } from "./operations.js";
import { isBannerOfferOpen } from "./bannerOffers.js";

const Id=Schema.Types.ObjectId;
const pool=new Schema({
  tenantId:String,campaignId:Id,funder:String,unitCostPaise:Number,budgetPaise:Number,stock:Number,
  used:{type:Number,default:0},spent:{type:Number,default:0},revision:{type:Number,default:1},
  dailyUnits:Number,perCustomer:Number
},{timestamps:true,optimisticConcurrency:true});
pool.index({tenantId:1,campaignId:1},{unique:true});
const Pool=model("RewardPool",pool);
const redemption=new Schema({
  tenantId:String,branchId:Id,campaignId:Id,orderId:{type:Id,unique:true},customerId:Id,restaurantId:Id,
  foodItemId:Id,quantity:{type:Number,required:true},cost:{type:Number,required:true},funder:String,
  status:{type:String,default:"HELD"},reversedAt:Date
},{timestamps:true});
redemption.index({tenantId:1,campaignId:1,status:1,createdAt:-1});
const Redemption=model("RewardRedemption",redemption);

operation("post","/rewards/:id/pool","super",async ({body,tenantId,session,params})=>{
  const campaignId=oid(params.id);
  const banner=await Banner.findOne({_id:campaignId,tenantId,dealType:"FOOD_GIFT_TIERS"}).session(session);
  ensure(banner,"Select a franchise drink campaign.",404);
  const funder=text(body.funder);
  ensure(["VENDOR","PLATFORM","FRANCHISE"].includes(funder),"Choose a funding source.");
  const values={stock:integer(body.stock,0),unitCostPaise:integer(body.unitCostPaise),budgetPaise:integer(body.budgetPaise,0),
    dailyUnits:integer(body.dailyUnits,0),perCustomer:integer(body.perCustomer,0),funder};
  const row=await Pool.findOne({tenantId,campaignId}).session(session);
  if (!row) {
    ensure(body.revision===0,"Reload the current reward pool.",409);
    return (await Pool.create([{tenantId,campaignId,...values}],{session}))[0];
  }
  ensure(row.revision===body.revision && values.stock>=row.used && values.budgetPaise>=row.spent,"Reload the pool or check the committed budget.",409);
  Object.assign(row,values);
  row.revision++;
  return row.save({session});
});
operation("get","/rewards/:id/pool","franchise.read",async ({tenantId,session,params})=>{
  const filter={tenantId,campaignId:oid(params.id)};
  const limits=await Pool.findOne(filter).session(session);
  return {limits,redemptions:await Redemption.find(filter).sort({createdAt:-1}).limit(200).session(session)};
});


operation("get","/rewards/:id/report","franchise.read",async ({tenantId,params,session,query})=>{
  const campaignId=oid(params.id);
  const limits=await Pool.findOne({tenantId,campaignId}).session(session).lean();
  ensure(limits,"Campaign budget not found.",404);
  const from=query.from?timestamp(query.from):new Date(0);
  const until=query.until?timestamp(query.until):new Date();
  ensure(from<until,"Invalid reporting interval.");
  const match={tenantId,campaignId,createdAt:{$gte:from,$lt:until},
    ...(query.branchId?{branchId:oid(query.branchId)}:{}),
    ...(query.restaurantId?{restaurantId:oid(query.restaurantId)}:{}),
    ...(query.customerId?{customerId:oid(query.customerId)}:{})};
  const summary=await Redemption.aggregate([
    {$match:match},
    {$group:{_id:{branch:"$branchId",restaurant:"$restaurantId",funder:"$funder",status:"$status"},
      orders:{$sum:1},units:{$sum:"$quantity"},costPaise:{$sum:"$cost"}}},
    {$sort:{"_id.branch":1,"_id.restaurant":1,"_id.funder":1,"_id.status":1}}
  ]).session(session);
  const history=await Redemption.find({...match,...(query.before?{_id:{$lt:oid(query.before)}}:{})})
    .sort({_id:-1}).limit(201).session(session).lean();
  return {from,until,summary,remainingBudgetPaise:limits.budgetPaise!-limits.spent,
    remainingStock:limits.stock!-limits.used,rows:history.slice(0,200),nextBefore:history.length>200?history[199]._id:null};
});

export async function rewardAvailable(tenantId:unknown,campaignId:unknown,quantity:number,customerId:unknown,session?:ClientSession) {
  const row=await Pool.findOne({tenantId,campaignId}).session(session??null);
  if (!row) return true;
  const cost=quantity*row.unitCostPaise!;
  if (!Number.isSafeInteger(cost)||row.used+quantity>row.stock! || row.spent+cost>row.budgetPaise!) return false;
  const base={tenantId,campaignId,status:{$ne:"REVERSED"}};
  if (row.perCustomer && await Redemption.countDocuments({...base,customerId}).session(session??null)>=row.perCustomer) return false;
  if (row.dailyUnits) {
    const midnight=new Date();
    midnight.setUTCHours(0,0,0,0);
    const [daily]=await Redemption.aggregate([{$match:{...base,createdAt:{$gte:midnight}}},{$group:{_id:null,total:{$sum:"$quantity"}}}]).session(session??null);
    if ((daily?.total??0)+quantity>row.dailyUnits) return false;
  }
  return true;
}

export async function holdReward(order:any,session:ClientSession) {
  const line=order.items.find((l:any)=>l.isFreeGift && l.campaignId);
  if (!line) return;
  const banner=await Banner.findById(line.campaignId).session(session).lean();
  ensure(banner && isBannerOfferOpen(banner),"Offer expired. Refresh your cart.",409);
  const filter={tenantId:banner.tenantId,campaignId:banner._id};
  const row=await Pool.findOne(filter).session(session);
  if(!row) return;
  ensure(String(row.tenantId)===String(order.tenantId) &&
    await rewardAvailable(banner.tenantId,banner._id,line.quantity,order.customerId,session),"This reward has reached a limit. Refresh your cart.",409);
  const cost=line.quantity*row.unitCostPaise!;
  row.used+=line.quantity;
  row.spent+=cost;
  await row.save({session});
  await Redemption.create([{...filter,branchId:order.branchId,orderId:order._id,customerId:order.customerId,
    restaurantId:order.restaurantId,foodItemId:line.foodItemId,quantity:line.quantity,cost,funder:row.funder}],{session});
}

// Reconcile all terminal paths, including timeout, admin cancellation and vendor rejection.
export async function reconcileRewards(){
  for await(const held of Redemption.find({status:"HELD"}).cursor()){
    const order=await Order.findOne({_id:held.orderId,tenantId:held.tenantId}).select("status").lean();
    if(!order || !["CANCELLED_BY_CUSTOMER","CANCELLED_BY_ADMIN","AUTO_CANCELLED","VENDOR_REJECTED","EXPIRED","DELIVERED"].includes(order.status))continue;
    await mongoose.connection.transaction(async session=>{
      const delivered=order.status==="DELIVERED";
      const claim=await Redemption.findOneAndUpdate({_id:held._id,status:"HELD"},{$set:delivered?{status:"EARNED"}:{status:"REVERSED",reversedAt:new Date()}},{session});
      if(claim && !delivered){
        const result=await Pool.updateOne({tenantId:held.tenantId,campaignId:held.campaignId,used:{$gte:held.quantity},spent:{$gte:held.cost}},
          {$inc:{used:-held.quantity,spent:-held.cost}},{session});
        ensure(result.matchedCount,"Reward account needs review.",409);
      }
    });
  }
}
