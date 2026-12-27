import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, apiGet, apiPost } from "./harness.mjs";

let db, baseUrl, token, manager, branch, other, vendor, plan, customer;
const path="/api/v1/operations/review-city";
const post=(url,body,who=token)=>apiPost(path+url,body,who);
const get=(url,who=token)=>apiGet(path+url,who);
const tenantId="review-city";
function success(r){assert.equal(r.status,200,JSON.stringify(r.body).slice(0,200));return r.body.data}
before(async ()=>{
  ({baseUrl}=await startTestServer());
  db=await import("../dist/models.js");
  const {createSession}=await import("../dist/lib/auth.js");
  plan=await db.SubscriptionPlan.create({code:"TEST-PLAN",name:"Test",active:true,services:["FOOD","GROCERY"]});
  await db.Tenant.create({tenantId,name:"Review",status:"PENDING",services:["FOOD","GROCERY"],planId:plan._id});
  await db.Tenant.create({tenantId:"other-city",name:"Other",status:"ACTIVE"});
  [branch,other]=await db.Branch.create(["One","Two"].map(name=>({tenantId,city:"Review",name})));
  const user=(name,role,extra={})=>db.User.create({email:name+"@test.local",name,role,status:"ACTIVE",...extra});
  token=await createSession((await user("director","SUPER_ADMIN"))._id,{});
  manager=await createSession((await user("manager","FRANCHISE_ADMIN",{tenantId}))._id,{});
  vendor=await user("vendor","VENDOR_OWNER",{tenantId});
  customer=await user("buyer","CUSTOMER");
});
after(stopTestServer);

test("franchise draft, document resubmission, review and activation respect ownership",async ()=>{
  assert.equal((await apiGet("/api/v1/operations/other-city/application",manager)).status,403);
  assert.equal((await get("/application",null)).status,401);
  const draft=success(await post("/application",{revision:0,state:"DRAFT",owner:"Owner",requiredDocuments:["Registration"]}));
  assert.equal(success(await get("/application",manager)).revision,1);
  assert.equal((await post("/application",{revision:0,state:"DRAFT"})).status,409);
  const upload=()=>post("/documents",{kind:"Registration",base64:Buffer.from("%PDF-1.4 synthetic").toString("base64")},manager);
  const first=success(await upload());
  assert.equal((await post("/documents/"+first._id+"/review",{state:"APPROVED",notes:"No"},manager)).status,403);
  success(await post("/documents/"+first._id+"/review",{state:"REJECTED",notes:"Unclear"}));
  const second=success(await upload());
  assert.equal(second.version,2);
  assert.ok(success(await get("/documents")).every(d=>!d.bytes));
  success(await post("/application",{revision:draft.revision,state:"SUBMITTED",contact:"Local",businessType:"Retail",registeredAddress:"Office",agree:true},manager));
  success(await post("/application",{revision:2,state:"PENDING_VERIFICATION"}));
  assert.equal((await post("/application",{revision:3,state:"APPROVED"})).status,409);
  success(await post("/documents/"+second._id+"/review",{state:"APPROVED",notes:"Checked"}));
  success(await post("/application",{revision:3,state:"APPROVED"}));
  success(await post("/application",{revision:4,state:"ACTIVE"}));
  const endsAt=new Date(Date.now()+86400000).toISOString();
  success(await post("/subscriptions",{planId:plan.id,reference:"term1",endsAt}));
  const {processTerms}=await import("../dist/routes/franchise.js");
  await processTerms(); await processTerms();
  assert.equal(success(await get("/subscriptions")).reminders.length,1);
});
test("branch schedules handle overnight hours, holidays and scope",async ()=>{
  const {isBranchOpen,parseSchedule}=await import("../dist/lib/branchSchedule.js");
  const schedule=parseSchedule({timezone:"UTC",windows:[{day:6,start:"22:00",end:"02:00"}]});
  const sunday=new Date("2026-12-20T01:00:00Z");
  assert.equal(isBranchOpen(schedule,"Food",sunday),true);
  assert.equal(isBranchOpen({...schedule,holidays:["2026-12-20"]},"Food",sunday),false);
  assert.equal(isBranchOpen(schedule,"Food",new Date("2026-12-20T02:00:00Z")),false);
  assert.throws(()=>parseSchedule({timezone:"UTC",windows:[{day:9,start:"12:00",end:"24:00"}]}));
  success(await post("/branches/"+branch.id+"/schedule",{timezone:"UTC",windows:[],closed:true}));
  assert.equal(success(await get("/branches/"+branch.id+"/schedule")).schedule.closed,true);
});
test("transfers isolate franchises and prevent repeated stock receipts",async ()=>{
  const product=(branchId,owner,stock)=>db.Product.create({branchId,tenantId:owner,service:"Grocery",sku:"TEST-ONE",vendorId:vendor._id,vendorName:"Test",unit:"kg",name:"Fixture",price:70,stock});
  const a=await product(branch._id,tenantId,10),b=await product(other._id,tenantId,0),c=await product(other._id,"other-city",0);
  const transfer={reference:"stock-ref",productId:a.id,destinationProductId:b.id,quantity:6};
  assert.equal((await post("/transfers",{...transfer,destinationProductId:c.id})).status,409);
  const row=success(await post("/transfers",transfer));
  const step=(name,params={})=>post("/transfers/"+row._id+"/"+name,{reference:name,...params});
  assert.equal((await step("dispatched")).status,409);
  for(const action of ["requested","approved","dispatched"])success(await step(action));
  const results=await Promise.all([step("receive",{received:2}),step("receive",{received:2})]);
  assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);
  assert.equal((await step("receive",{reference:"overflow",received:5})).status,409);
  success(await step("receive",{reference:"last",received:3,damaged:1,reason:"damaged in transit"}));
  success(await step("reconciled"));
  assert.equal((await db.Product.findById(a._id)).stock,4);
  assert.equal((await db.Product.findById(b._id)).stock,5);
  assert.equal((await step("receive",{reference:"again",received:1})).status,409);
});

test("reward thresholds support a configurable 2 L tier and recalculate on cart changes",async ()=>{
  const {validateGiftTiers,giftProgress}=await import("../dist/lib/gifts.js");
  const giftTiers=[250,500,1000,2000].map((bottleSizeMl,i)=>({bottleSizeMl,minimumOrder:100*(i+1)}));
  validateGiftTiers(giftTiers);
  assert.throws(()=>validateGiftTiers([giftTiers[0],giftTiers[0]]));
  const preview=(amount,id="restaurant")=>giftProgress([{giftRestaurantIds:["restaurant"],giftTiers}],id,amount);
  assert.equal(preview(400).applied.bottleSizeMl,2000);
  assert.equal(preview(399).remaining,1);
  assert.equal(preview(199).applied.bottleSizeMl,250);
  assert.equal(preview(99).applied,null);
  assert.equal(preview(400,"other").applied,null);
});

test("homepage requires approval, rejects invalid references and restores earlier content",async ()=>{
  const root="/branches/"+other.id+"/homepage";
  const {mintServiceabilityProof}=await import("../dist/lib/serviceabilityProof.js");
  const branchHeaders={"x-goocart-service":"FOOD","x-goocart-serviceability":mintServiceabilityProof(other.id,tenantId,"FOOD")};
  const read=async()=>success(await apiGet("/api/v1/homepage?branchId="+other.id+"&build=12",null,branchHeaders));
  const components=[{kind:"INFO",title:"Welcome",body:"Synthetic content"}];
  const draft=success(await post(root,{components,baseVersion:0}));
  assert.equal(success(await get(root+"/"+draft._id+"/preview",manager)).components[0].title,"Welcome");
  assert.equal((await read()).version,null);
  assert.equal((await post(root,{components,baseVersion:0})).status,409);
  const publish=async row=>{
    const p=root+"/"+row._id;
    success(await post(p+"/submit",{}));
    assert.equal((await post(p+"/review",{state:"APPROVED"},manager)).status,403);
    success(await post(p+"/review",{state:"APPROVED"}));
    success(await post(p+"/review",{state:"PUBLISHED"}));
  };
  await publish(draft);
  assert.equal((await read()).version,1);
  const second=success(await post(root,{components:[{...components[0],title:"New"}],baseVersion:1}));
  await publish(second);
  assert.equal((await read()).components[0].title,"New");
  success(await post(root+"/"+second._id+"/review",{state:"WITHDRAWN"}));
  assert.equal((await read()).components[0].title,"Welcome");
  const invalid=success(await post(root,{components:[{kind:"PRODUCTS",title:"Test",ids:[customer.id]}],baseVersion:2}));
  assert.equal((await post(root+"/"+invalid._id+"/submit",{})).status,409);
});

test("COD deposits cannot exceed collected cash or be approved twice",async ()=>{
  const order=await db.ServiceOrder.create({tenantId,branchId:branch._id,reference:"cod-test",customerId:customer._id,
    service:"Grocery",partnerId:vendor._id,status:"DELIVERED",total:100,paymentMethod:"COD"});
  const root="/finance/orders/"+order.id;
  success(await post(root+"/record",{}));
  assert.equal((await post(root+"/record",{})).status,409);
  const request=(kind,amountPaise,reference)=>post(root+"/requests",{kind,amountPaise,reference,reason:"Synthetic cash test"});
  success(await request("COLLECT",10000,"c1"));
  const deposit=success(await request("DEPOSIT",6000,"d1"));
  assert.equal((await request("DEPOSIT",4001,"over")).status,409);
  const review="/finance/requests/"+deposit._id+"/review";
  success(await post(review,{approve:true}));
  assert.equal((await post(review,{approve:true})).status,409);
  const report=success(await get("/finance?orderId="+order.id));
  assert.equal(report.balances[0].deposited,6000);
  assert.equal(report.entries.length,3);
  assert.ok(report.entries.every(e=>Number.isSafeInteger(e.paise)&&e.debit!==e.credit));
});
async function webhook(id,event,item,invalid=false){
  const {createHmac}=await import("node:crypto");
  const raw=JSON.stringify({event,payload:{[event.split(".")[0]]:{entity:item}}});
  const key=process.env.RAZORPAY_WEBHOOK_SECRET="synthetic-webhook-only";
  const signature=createHmac("sha256",key).update(raw).digest("hex");
  return fetch(baseUrl+"/api/v1/payments/razorpay/webhook",{method:"POST",headers:{"content-type":"application/json","x-razorpay-event-id":id,
    "x-razorpay-signature":invalid?"0".repeat(64):signature},body:raw});
}
test("partial refunds reserve balances and duplicate signed events cannot post twice",async ()=>{
  const order=await db.ServiceOrder.create({tenantId,branchId:branch._id,reference:"online",customerId:customer._id,service:"Grocery",status:"DELIVERED",
    total:120,paymentStatus:"PAID",paymentMethod:"UPI",razorpayPaymentId:"pay_online"});
  await db.PaymentIntent.create({tenantId,customerId:customer._id,status:"COMPLETED",scope:"SERVICE",keyId:"test",amountPaise:12000,
    resourceId:order._id,resourceType:"ServiceOrder",razorpayPaymentId:"pay_online",razorpayOrderId:"order_online",idempotencyKey:"online",
    expiresAt:new Date(),cleanupAt:new Date(Date.now()+86400000),payload:{service:"Grocery"}});
  const root="/finance/orders/"+order.id;
  success(await post(root+"/record",{}));
  const refund=reference=>post(root+"/requests",{kind:"REFUND",reference,reason:"Return",amountPaise:6000});
  for(const ref of ["first","second"]){
    const request=success(await refund(ref));
    const url="/finance/requests/"+request._id;
    success(await post(url+"/review",{approve:true}));
    const id="rfnd_"+ref;
    success(await post(url+"/link",{providerReference:id}));
    const entity={id,status:"processed",currency:"INR",amount:6000,payment_id:"pay_online"};
    assert.equal((await webhook(ref,"refund.processed",entity,true)).status,400);
    assert.equal((await webhook(ref,"refund.processed",entity)).status,200);
    const duplicate=await webhook(ref,"refund.processed",entity);
    assert.equal((await duplicate.json()).data.result,"DUPLICATE");
  }
  assert.equal((await refund("excess")).status,409);
  const report=success(await get("/finance?orderId="+order.id));
  assert.equal(report.balances[0].refunded,12000);
  assert.equal(report.entries.length,3);
});
test("an expired captured payment uses its verified ID once and waits for completion",async t=>{
  const {createHmac}=await import("node:crypto");
  const {verifyRazorpayPayment,refundRazorpayPayment}=await import("../dist/lib/razorpay.js");
  process.env.RAZORPAY_KEY_ID="synthetic";
  process.env.RAZORPAY_KEY_SECRET="fixture";
  const intent=await db.PaymentIntent.create({customerId:customer._id,scope:"FOOD",keyId:"test",amountPaise:9000,
    payload:{paymentMethod:"UPI"},status:"PENDING",idempotencyKey:"expiry",razorpayOrderId:"order_test",
    expiresAt:new Date(Date.now()-10000),cleanupAt:new Date(Date.now()+86400000)});
  let sent=0;
  const provider={id:"rfnd_test",payment_id:"pay_test",amount:9000,currency:"INR",status:"pending"};
  const stub=t.mock.method(globalThis,"fetch",async (url,options)=>{
    const path=new URL(url).pathname;
    if(path==="/v1/payments/pay_test")return Response.json({order_id:"order_test",amount:9000,currency:"INR",status:"captured"});
    if(path==="/v1/orders/order_test")return Response.json({amount:9000,currency:"INR",notes:{paymentIntentId:intent.id,customerId:customer.id}});
    assert.equal(path,"/v1/payments/pay_test/refund");
    assert.equal(JSON.parse(options.body).amount,9000);
    sent++;
    return Response.json(provider);
  });
  const signature=createHmac("sha256","fixture").update("order_test|pay_test").digest("hex");
  await assert.rejects(verifyRazorpayPayment({intent,paymentId:"pay_test",signature,expectedAmountRupees:90}),{code:"PAYMENT_ATTEMPT_EXPIRED"});
  await assert.rejects(refundRazorpayPayment(intent),{code:"REFUND_STATE_CHANGED"});
  assert.equal(sent,1);
  stub.mock.restore();
  assert.equal((await db.PaymentIntent.findById(intent.id)).status,"REFUND_PENDING");
  assert.equal((await db.PaymentIntent.findById(intent.id).lean()).cleanupAt,undefined);
  await webhook("processed","refund.processed",{...provider,status:"processed"});
  await webhook("late-failed","refund.failed",{...provider,status:"failed"});
  assert.equal((await db.PaymentIntent.findById(intent.id)).status,"REFUNDED");
});

test("reward pool rejects concurrent overcommit and releases cancellation only once",async ()=>{
  const {holdReward,reconcileRewards}=await import("../dist/lib/rewardPool.js");
  const banner=await db.Banner.create({tenantId,service:"FOOD",imageUrl:"https://example.test/fixture",active:true,
    dealType:"FOOD_GIFT_TIERS",giftTiers:[{minimumOrder:100,bottleSizeMl:2000,quantity:1}]});
  const route="/rewards/"+banner.id+"/pool";
  success(await post(route,{revision:0,budgetPaise:1000,unitCostPaise:1000,stock:1,perCustomer:1,dailyUnits:1,funder:"PLATFORM"}));
  const create=orderNumber=>db.Order.db.transaction(async session=>{
    const [order]=await db.Order.create([{tenantId,branchId:branch._id,orderNumber,customerId:customer._id,restaurantId:vendor._id,
      paymentMethod:"COD",paymentStatus:"NOT_APPLICABLE",deliveryAddress:{},deliveryOtp:"111111",pickupOtp:"222222",
      items:[{isFreeGift:true,quantity:1,campaignId:banner._id,unitPrice:0,lineTotal:0}]}],{session});
    await holdReward(order,session);
    return order;
  });
  const outcomes=await Promise.allSettled([create("A"),create("B")]);
  assert.equal(outcomes.filter(o=>o.status==="fulfilled").length,1);
  const winner=outcomes.find(o=>o.status==="fulfilled").value;
  assert.equal(success(await get(route)).limits.spent,1000);
  await db.Order.updateOne({_id:winner._id},{$set:{status:"CANCELLED_BY_CUSTOMER"}});
  await reconcileRewards();await reconcileRewards();
  const result=success(await get(route));
  assert.equal(result.limits.spent,0);
  assert.equal(result.limits.used,0);
  assert.equal(result.redemptions[0].status,"REVERSED");
  const report=route.replace("/pool","/report");
  const data=success(await get(report+"?branchId="+branch.id));
  assert.equal(data.summary[0]._id.status,"REVERSED");
  assert.equal(data.summary[0].costPaise,1000);
  assert.equal(data.remainingBudgetPaise,1000);
  assert.equal(success(await get(report+"?branchId="+other.id)).rows.length,0);
});
test("marketing audience requires branch history and respects opt-out",async ()=>{
  const {audienceUsers}=await import("../dist/lib/pushCampaigns.js");
  const audience=branchId=>audienceUsers({tenantId,branchId,audience:"ALL"});
  assert.deepEqual((await audience(branch.id)).map(u=>String(u._id)),[customer.id]);
  const scopedCustomer=await db.User.create({email:"scoped-buyer@test.local",name:"Scoped buyer",role:"CUSTOMER",status:"ACTIVE",tenantId,branchId:branch._id});
  assert.ok((await audience(branch.id)).map(u=>String(u._id)).includes(String(scopedCustomer._id)),"ALL campaigns include branch customers before their first order");
  assert.deepEqual(await audience(other.id),[]);
  await db.User.updateOne({_id:customer._id},{$set:{promotionsEnabled:false}});
  const afterOptOut=(await audience(branch.id)).map(u=>String(u._id));
  assert.deepEqual(afterOptOut,[String(scopedCustomer._id)]);
});
test("assigning a restricted operations role revokes the existing session",async ()=>{
  const role=success(await post("/roles",{label:"Inventory view",permissions:["stock.read"],active:true}));
  const user=await db.User.findOne({tenantId,role:"FRANCHISE_ADMIN"});
  success(await post("/staff/"+user.id+"/role",{roleId:role._id}));
  assert.equal((await get("/application",manager)).status,401);
  const {createSession}=await import("../dist/lib/auth.js");
  const replacement=await createSession(user._id,{});
  assert.equal((await get("/application",replacement)).status,403);
  assert.equal((await get("/transfers",replacement)).status,200);
});

test("commission tiers, franchise statements and internal promotional credit reversals",async ()=>{
  const terms={basis:"ITEMS",tiers:[{from:0,rateBps:500,fixedPaise:0},{from:10000,rateBps:750,fixedPaise:0}]};
  const root="/finance";
  assert.equal(success(await post(root+"/commission-preview",{...terms,basePaise:10000})).amountPaise,750);
  success(await post(root+"/agreements",{...terms,service:"GROCERY",branchId:branch.id}));
  const order=await db.ServiceOrder.create({tenantId,branchId:branch._id,reference:"statement1",customerId:customer._id,
    service:"Grocery",partnerId:vendor._id,status:"DELIVERED",total:100,details:{bill:{itemTotal:100}},paymentMethod:"COD"});
  const url=root+"/orders/"+order.id;
  success(await post(url+"/record",{}));
  for (const kind of ["COLLECT","DEPOSIT"]){
    const row=success(await post(url+"/requests",{kind,amountPaise:10000,reference:"settle"+kind,reason:"Test"}));
    if(kind==="DEPOSIT")success(await post(root+"/requests/"+row._id+"/review",{approve:true}));
  }
  const data={orderIds:[order.id],beneficiaryRef:"fixture",reference:"royalty1"};
  const draft=success(await post(root+"/statements",data));
  assert.equal(draft.totalPaise,750);
  assert.equal((await post(root+"/statements",{...data,reference:"royalty2"})).status,409);
  const route=root+"/statements/"+draft._id+"/review";
  success(await post(route,{state:"APPROVED"}));
  success(await post(route,{state:"RECORDED",paymentReference:"synthetic-only"}));
  assert.equal((await post(route,{state:"RECORDED",paymentReference:"synthetic-only"})).status,409);
  const credit=success(await post(root+"/credits",{orderId:order.id,kind:"CASHBACK",amountPaise:500,reference:"bonus",reason:"Promotion"}));
  const adjust=root+"/credits/"+credit._id+"/adjust";
  const debit={action:"DEBIT",reference:"use",amountPaise:490,reason:"Synthetic adjustment"};
  success(await post(adjust,debit));
  assert.equal((await post(adjust,{...debit,reference:"overdraw"})).status,409);
  const reverse={...debit,action:"REVERSE",reference:"undo",reversalOf:"use"};
  success(await post(adjust,reverse));
  assert.equal((await post(adjust,{...reverse,reference:"undo2"})).status,409);
  assert.equal(success(await get(root+"/credits/"+customer.id)).availablePaise,500);
});

test("failed parcel returns require a new code and never expose it to the partner",async ()=>{
  const {createSession}=await import("../dist/lib/auth.js");
  const courier=await db.User.create({name:"Partner",email:"fixture-partner@test.local",role:"DELIVERY_PARTNER",status:"ACTIVE",partnerApprovalStatus:"APPROVED"});
  const login=await createSession(courier._id,{});
  const job=await db.ServiceOrder.create({service:"Parcel",reference:"return-test",customerId:customer._id,partnerId:courier._id,status:"IN_TRANSIT",total:45,
    details:{verificationCode:"1111",pickupVerificationCode:"2222"}});
  const change=(to,extra={})=>apiPost("/api/v1/partner/service-jobs/"+job.id+"/status",{to,...extra},login);
  assert.equal((await change("DELIVERY_FAILED")).status,400);
  success(await change("DELIVERY_FAILED",{reason:"Recipient unavailable"}));
  const response=success(await change("RETURNING"));
  assert.equal(response.job.details.returnCode,undefined);
  const code=(await db.ServiceOrder.findById(job._id)).details.returnCode;
  assert.match(code,/^\d{6}$/);
  const legacy=success(await apiGet("/api/goocart",login));
  assert.equal(JSON.stringify(legacy).includes('"returnCode"'),false);
  assert.equal((await change("RETURNED",{code:"1111"})).status,401);
  assert.equal(success(await change("RETURNED",{code})).job.status,"RETURNED");
  assert.equal((await change("RETURNED",{code})).status,409);
});

test("store catalog import validates all rows and requires approval before customer visibility",async()=>{
  const {runWithTenantScope}=await import("../dist/lib/tenantContext.js");
  const root="/branches/"+other.id;
  const row={sku:"GROCERY-1",service:"Grocery",name:"Test item",pricePaise:4550,stock:20,unit:"kg",category:"Test"};
  const preview=async rows=>success(await post(root+"/import/preview",{rows}));
  const invalid=await preview([row,row,{...row,pricePaise:-1}]);
  assert.equal(invalid.errors.length,2);
  assert.equal(invalid.importId,null);
  const batch=await preview([row]);
  assert.ok(batch.importId);
  const confirm="/import/"+batch.importId+"/confirm";
  assert.equal((await post("/branches/"+branch.id+confirm,{})).status,409);
  const {ids:[id]}=success(await post(root+confirm,{}));
  assert.equal((await post(root+confirm,{})).status,409);
  const read=(target=other.id)=>runWithTenantScope({tenantId,role:"PUBLIC",branchIds:[target]},()=>db.Product.findById(id).lean().exec());
  assert.equal(await read(),null);
  const approve=state=>post(root+"/products/"+id+"/visibility",{state});
  success(await approve("APPROVED"));
  assert.equal((await read()).price,45.5);
  assert.equal(await read(branch.id),null);
  success(await approve("HIDDEN"));
  assert.equal(await read(),null);
});

test("subscription expiry, reminders and renewal preserve existing obligations",async()=>{
  const {processTerms}=await import("../dist/routes/franchise.js");
  const now=Date.now(),before=success(await get("/finance/statements")).map(s=>s._id);
  await db.Tenant.updateOne({tenantId},{$set:{subscriptionEndsAt:new Date(now-1000),subscriptionStatus:"ACTIVE"}});
  await processTerms();
  await processTerms();
  assert.equal((await db.Tenant.findOne({tenantId})).subscriptionStatus,"PAST_DUE");
  const history=success(await get("/subscriptions"));
  assert.equal(history.reminders.filter(r=>r.kind==="EXPIRED").length,1);
  success(await post("/subscriptions",{planId:plan.id,endsAt:new Date(now+86400000).toISOString(),reference:"synthetic-renewal"}));
  assert.equal((await db.Tenant.findOne({tenantId})).subscriptionStatus,"ACTIVE");
  assert.deepEqual(success(await get("/finance/statements")).map(s=>s._id),before);
});

test("payout adapter requires approval and an explicit retry after failure, and posts once",async t=>{
  const {TestPayoutAdapter,processTestPayouts}=await import("../dist/routes/statements.js");
  const prev=process.env.GOOCART_QA;
  t.after(()=>{ if(prev==null)delete process.env.GOOCART_QA; else process.env.GOOCART_QA=prev; });
  const order=await db.ServiceOrder.create({tenantId,branchId:branch._id,reference:"payout1",customerId:customer._id,
    service:"Grocery",partnerId:vendor._id,status:"DELIVERED",total:150,details:{bill:{itemTotal:100}},paymentMethod:"COD"});
  const url="/finance/orders/"+order.id;
  success(await post(url+"/record",{}));
  for(const kind of ["COLLECT","DEPOSIT"]){
    const request=success(await post(url+"/requests",{kind,amountPaise:15000,reference:"payout"+kind,reason:"Test"}));
    if(kind==="DEPOSIT")success(await post("/finance/requests/"+request._id+"/review",{approve:true}));
  }
  const root="/finance/statements";
  const s=success(await post(root,{orderIds:[order.id],beneficiaryRef:"test",reference:"payout-qa"}));
  const pay=body=>post(root+"/"+s._id+"/payout",body);
  process.env.GOOCART_QA="1";
  assert.equal((await pay({reference:"initial"})).status,409);
  success(await post(root+"/"+s._id+"/review",{state:"APPROVED"}));
  process.env.GOOCART_QA="0";
  assert.equal((await pay({reference:"initial"})).status,409);
  process.env.GOOCART_QA="1";
  const first=success(await pay({reference:"initial"}));
  assert.equal(success(await pay({reference:"initial"})).key,first.key);
  const mock=new TestPayoutAdapter(["FAILED","SUCCESS"]);
  const find=async()=>success(await get(root)).find(r=>r._id===s._id);
  await processTestPayouts(mock);
  assert.equal((await find()).state,"FAILED");
  assert.equal((await pay({reference:"second"})).status,409);
  success(await pay({reference:"second",retryOf:first.key,reason:"Confirmed failed"}));
  await Promise.all([processTestPayouts(mock),processTestPayouts(mock)]);
  assert.equal((await find()).state,"RECORDED");
  assert.equal((await find()).payouts.length,2);
  assert.equal(success(await get("/finance")).entries.filter(e=>e.orderId===order.id && e.debit==="FRANCHISE_SHARE").length,1);
});

test("stock movement history balances rejections, releases, holds and sales",async()=>{
  const {reserveLines,consumeReservations,releaseReservations}=await import("../dist/lib/inventory.js");
  const item=await db.Product.create({tenantId,branchId:other._id,vendorId:vendor._id,service:"Grocery",name:"Test stock",vendorName:"test",stock:8,price:1});
  const reserve=quantity=>reserveLines([{productId:item._id,quantity}],customer._id);
  await assert.rejects(reserve(-1),/INVALID_RESERVATION_QUANTITY/);
  const view=async()=>success(await get("/branches/"+other.id+"/stock?productId="+item.id));
  const first=(await reserve(3)).reservations[0];
  const during=(await view()).items[0];
  assert.deepEqual([during.available,during.reserved,during.physical],[5,3,8]);
  await releaseReservations([first.reservationId]);
  assert.equal(await releaseReservations([first.reservationId]),0);
  const second=(await reserve(2)).reservations[0];
  await consumeReservations([second.reservationId],new db.Order.base.Types.ObjectId());
  const end=await view();
  assert.equal(end.items[0].physical,6);
  assert.equal(end.movements.length,4);
  assert.equal(end.movements.reduce((s,m)=>s+m.quantity,0),-2);
  assert.ok(end.movements.every(m=>m.previous+m.quantity===m.balance));
  assert.equal(end.movements.find(m=>m.kind==="SOLD").units,2);
});

test("payment retention migration defaults to dry run, guards counts and preserves abandoned TTL",async()=>{
  const {retentionReview}=await import("../scripts/migrations/phase58-retention.mjs");
  const conn=db.PaymentIntent.db.db;
  const row=await db.PaymentIntent.create({tenantId,customerId:customer._id,status:"PENDING",scope:"SERVICE",keyId:"local",amountPaise:100,
    payload:{},idempotencyKey:"abandoned",expiresAt:new Date(),cleanupAt:new Date(Date.now()+86400000)});
  const before=await retentionReview(conn);
  assert.ok(before.retentionCandidates>0);
  assert.equal(before.updated,0);
  await assert.rejects(retentionReview(conn,{apply:true,expectedCount:0}));
  assert.equal((await retentionReview(conn)).retentionCandidates,before.retentionCandidates);
  assert.equal((await retentionReview(conn,{apply:true,expectedCount:before.retentionCandidates})).updated,before.retentionCandidates);
  assert.equal((await retentionReview(conn)).retentionCandidates,0);
  assert.ok((await db.PaymentIntent.findById(row.id)).cleanupAt);
});

test("term grace period, payment records and suspension use stored commercial terms",async ()=>{
  const {processTerms}=await import("../dist/routes/franchise.js");
  const {termExpired}=await import("../dist/lib/subscription.js");
  const now=Date.now();
  const endsAt=new Date(now+3*86400000),graceEndsAt=new Date(now+4*86400000);
  const sub="/subscriptions";
  const term=success(await post(sub,{planId:plan.id,endsAt:endsAt.toISOString(),graceEndsAt:graceEndsAt.toISOString(),reference:"review-invoice",
    invoice:{onboardingPaise:1000,taxPaise:100,dueAt:endsAt.toISOString()}}));
  assert.equal(term.invoice.amountPaise,1100);
  const receipt=body=>post(sub+"/"+term._id+"/receipts",body);
  assert.equal(success(await receipt({amountPaise:500,reference:"a"})).invoice.state,"PARTIAL");
  assert.equal((await receipt({amountPaise:500,reference:"a"})).status,409);
  assert.equal((await receipt({amountPaise:601,reference:"b"})).status,409);
  assert.equal(success(await receipt({amountPaise:600,reference:"b"})).invoice.state,"PAID");
  const status=status=>post(sub+"/status",{status,reason:"Test"});
  success(await status("SUSPENDED"));
  const {mintServiceabilityProof}=await import("../dist/lib/serviceabilityProof.js");
  assert.equal((await apiGet("/api/v1/homepage?branchId="+other.id,null,{"x-goocart-service":"FOOD","x-goocart-serviceability":mintServiceabilityProof(other.id,tenantId,"FOOD")})).status,404);
  success(await status("ACTIVE"));
  await processTerms(endsAt);
  const current=await db.Tenant.findOne({tenantId});
  assert.equal(current.subscriptionStatus,"ACTIVE");
  assert.equal(termExpired(current,endsAt),false);
  assert.equal(termExpired(current,graceEndsAt),true);
  assert.equal(success(await get(sub)).reminders.filter(r=>r.kind==="GRACE").length,1);
});

test("financial reconciliation queues a cash discrepancy only once and never edits the balance",async()=>{
  const {reconcileAccounts,Balance}=await import("../dist/routes/financeOperations.js");
  const row=await Balance.findOne({tenantId,method:"COD",deposited:{$gt:0}});
  const previous=row.deposited;
  await Balance.updateOne({_id:row._id},{$inc:{deposited:1}});
  await reconcileAccounts();await reconcileAccounts();
  const report=success(await get("/finance"));
  const alerts=report.exceptions.filter(e=>e.reference==="balance:"+row.id+":cash receipt mismatch");
  assert.equal(alerts.length,1);
  assert.equal((await Balance.findById(row.id)).deposited,previous+1);
  await Balance.updateOne({_id:row._id},{$set:{deposited:previous}});
  const route="/finance/exceptions/"+alerts[0]._id+"/resolve";
  success(await post(route,{resolution:"Synthetic balance restored"}));
  assert.equal((await post(route,{resolution:"Duplicate review"})).status,409);
});
