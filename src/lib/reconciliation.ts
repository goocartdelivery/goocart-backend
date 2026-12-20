import { Schema, model, type ClientSession } from "mongoose";
const issueSchema=new Schema({reference:{type:String,unique:true,required:true},reason:String,tenantId:String,
  state:{type:String,default:"OPEN"},resolvedBy:Schema.Types.ObjectId,resolution:String,resolvedAt:Date},{timestamps:true});
export const Exception=model("ReconciliationException",issueSchema);
export async function exception(reference:string,reason:string,tenantId?:string,session?:ClientSession){
  await Exception.updateOne({reference},{$setOnInsert:{reference,reason,tenantId:tenantId??null,state:"OPEN"}},{session,upsert:true});
}
