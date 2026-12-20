// Safe by default. No connection or mutation on import, no .env loading,
// no indexes created and no monetary values, customer IDs or URIs in output.
import mongoose from "mongoose";
import {pathToFileURL} from "node:url";

export async function retentionReview(db,{apply=false,expectedCount}={}) {
  const intents=db.collection("paymentintents");
  const filter={cleanupAt:{$type:"date"},$or:[
    {status:{$in:["VERIFIED","COMPLETED","REFUND_PENDING","REFUND_REVIEW","REFUNDED"]}},
    {razorpayPaymentId:{$type:"string",$ne:""}}
  ]};
  const [duplicates]=await db.collection("products").aggregate([
    {$match:{sku:{$type:"string"}}},
    {$group:{_id:{tenant:"$tenantId",branch:"$branchId",vendor:"$vendorId",sku:"$sku"},n:{$sum:1}}},
    {$match:{n:{$gt:1}}},{$count:"groups"}
  ]).toArray();
  const report={version:1,mode:apply?"apply":"dry-run",duplicateSkuGroups:duplicates?.groups??0,
    retentionCandidates:await intents.countDocuments(filter),updated:0};
  if(!apply) return report;
  if(report.duplicateSkuGroups || !Number.isSafeInteger(expectedCount) || expectedCount!==report.retentionCandidates)
    throw new Error("Run dry-run and review the counts first");
  const session=db.client.startSession();
  try {
    await session.withTransaction(async()=>{
      const result=await intents.updateMany(filter,{$unset:{cleanupAt:1}},{session});
      if(result.modifiedCount!==expectedCount)throw new Error("Counts changed during review");
      report.updated=result.modifiedCount;
    });
  } finally {await session.endSession();}
  return report;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const uri=process.env.MONGODB_URI,name=process.env.MONGODB_DB;
    const apply=process.argv.includes("--apply");
    if(!uri||!name||!process.argv.slice(2).every(a=>a==="--apply"||a==="--dry-run")||process.argv.length>3)
      throw new Error("Missing database or invalid option");
    if(apply && process.env.GOOCART_CONFIRM_RETENTION_DB!==name)throw new Error("Check database");
    await mongoose.connect(uri,{dbName:name,autoIndex:false,autoCreate:false});
    console.log(JSON.stringify(await retentionReview(mongoose.connection.db,{
      apply,expectedCount:Number(process.env.GOOCART_EXPECTED_INTENTS)
    })));
  }catch{
    console.error("Retention review failed. Check connection, database confirmation, replica set and reviewed counts.");
    process.exitCode=1;
  }finally{await mongoose.disconnect();}
}
