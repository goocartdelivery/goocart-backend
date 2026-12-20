import { Schema,model } from "mongoose";
import { Product } from "../models.js";
import { ensure, integer, oid, operation, text, timestamp } from "../lib/operations.js";
import { normalizeServiceKey } from "../lib/serviceability.js";
import { StockMovement } from "../lib/stockMovement.js";

const batchSchema=new Schema({
  tenantId:String,branchId:Schema.Types.ObjectId,actor:Schema.Types.ObjectId,
  rows:[Schema.Types.Mixed],state:{type:String,default:"PREVIEW"},expiresAt:Date,confirmedAt:Date
},{timestamps:true});
batchSchema.index({expiresAt:1},{expireAfterSeconds:0});
const Batch=model("CatalogImport",batchSchema);
const path="/branches/:branchId/import";
const fields=["sku","service","name","pricePaise","unit","stock","category","brand","barcode","mrpPaise","imageUrl","prescriptionRequired"];
operation("get",path,"stock.read",async()=>({fields,maxRows:200,currency:"INR"}));

function parseRow(input:any,services:string[]){
  ensure(input && typeof input==="object" && Object.keys(input).every(k=>fields.includes(k)),"Use only the fields in the import template.");
  const sku=text(input.sku,64).toUpperCase();
  ensure(/^[A-Z0-9_.,/-]+$/.test(sku),"Invalid SKU.");
  const service=text(input.service,32);
  ensure(["Grocery","Vegetables","Mart","Medicine","Meat"].includes(service) && services.includes(normalizeServiceKey(service)),"Choose an enabled store service.");
  const price=integer(input.pricePaise)/100;
  const mrp=input.mrpPaise==null?null:integer(input.mrpPaise,input.pricePaise)/100;
  if (service==="Medicine") ensure(typeof input.prescriptionRequired==="boolean","Specify prescription policy.");
  const imageUrl=input.imageUrl?text(input.imageUrl,1500):null;
  if (imageUrl) {
    const url=new URL(imageUrl);
    ensure(url.protocol==="https:" && !url.username && !url.password,"Use an HTTPS image URL.");
  }
  const name=text(input.name,180);
  ensure(name.length>=2,"Enter the product name.");
  return {sku,service,name,price,mrp,stock:integer(input.stock,0,1000000000),unit:text(input.unit,64),
    category:text(input.category,80),brand:input.brand?text(input.brand,100):undefined,barcode:input.barcode?text(input.barcode,64):undefined,
    imageUrl,prescriptionRequired:input.prescriptionRequired===true};
}
operation("post",path+"/preview","stock.adjust",async({tenantId,branchId,tenant,actor,body,session})=>{
  ensure(Array.isArray(body.rows)&&body.rows.length>0&&body.rows.length<=200,"Upload between 1 and 200 rows.");
  const errors=[],rows=[],seen=new Set<string>();
  const existing=await Product.distinct("sku",{tenantId,branchId,vendorId:actor._id,sku:{$exists:true}}).session(session);
  for(const [index,input] of body.rows.entries()){
    try{
      const row=parseRow(input,tenant.services);
      ensure(!existing.includes(row.sku) && !seen.has(row.sku),"Duplicate SKU.");
      seen.add(row.sku);
      rows.push(row);
    } catch(e){errors.push({row:index+1,message:e instanceof Error?e.message:"Invalid row."});}
  }
  if (errors.length) return {errors,rows,importId:null};
  const [batch]=await Batch.create([{tenantId,branchId,actor:actor._id,rows,expiresAt:new Date(Date.now()+1800000)}],{session});
  return {errors,rows,importId:batch._id,expiresAt:batch.expiresAt};
});
operation("post",path+"/:id/confirm","stock.adjust",async({tenantId,branchId,tenant,params,actor,session})=>{
  const batch=await Batch.findOneAndUpdate({_id:oid(params.id),tenantId,branchId,actor:actor._id,state:"PREVIEW",expiresAt:{$gt:new Date()}},
    {$set:{state:"CONFIRMED",confirmedAt:new Date()},$unset:{expiresAt:1}},{session});
  ensure(batch,"Import already confirmed, expired or unavailable.",409);
  const ids=[];
  for(const row of batch.rows){
    ensure(tenant.services.includes(normalizeServiceKey(row.service)),"Service disabled since preview.",409);
    const [product]=await Product.create([{...row,tenantId,branchId,vendorId:actor._id,vendorName:tenant.name,listingState:"PENDING"}],{session});
    ids.push(product._id);
    await StockMovement.create([{tenantId,branchId,productId:product._id,actorId:actor._id,quantity:row.stock,previous:0,balance:row.stock,
      reason:"Catalog import",reference:"batch:"+batch._id+":"+product._id,kind:"OPENING_STOCK"}],{session});
  }
  return {importId:batch._id,ids,count:ids.length};
});
operation("post","/branches/:branchId/products/:id/visibility","super",async ({tenantId,branchId,body,session,params})=>{
  const listingState=text(body.state);
  ensure(["APPROVED","REJECTED","HIDDEN"].includes(listingState),"Invalid listing state.");
  const startsAt=body.startsAt?timestamp(body.startsAt):null, endsAt=body.endsAt?timestamp(body.endsAt):null;
  ensure(!startsAt||!endsAt||startsAt<endsAt,"Invalid publication window.");
  const product=await Product.findOneAndUpdate({tenantId,branchId,_id:oid(params.id)},{$set:{listingState,startsAt,endsAt}},{session,new:true});
  ensure(product,"Product unavailable.",404);
  return product;
});
