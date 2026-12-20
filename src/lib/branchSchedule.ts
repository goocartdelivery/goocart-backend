import { Branch, SubscriptionPlan, Tenant } from "../models.js";
import { ensure, operation, text, timestamp } from "./operations.js";
import { termExpired } from "./subscription.js";
import { currentTenantScope } from "./tenantContext.js";
import { evaluateBranchCoverage, isCoordinates, normalizeServiceKey } from "./serviceability.js";

type Window = { day: number; start: string; end: string; service: string };
type Schedule = { timezone: string; windows: Window[]; holidays: string[]; closedUntil?: Date | null; closed: boolean };
export function parseSchedule(input: any): Schedule {
  const timezone=text(input.timezone);
  try { new Intl.DateTimeFormat("en",{timeZone:timezone}); } catch { ensure(false,"Invalid timezone."); }
  ensure(Array.isArray(input.windows) && input.windows.length<=200,"Invalid time ranges.");
  const windows=input.windows.map((w:any)=>{
    const valid = (v:unknown)=>typeof v==="string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    ensure(Number.isInteger(w?.day) && w.day>=0 && w.day<=6 && valid(w.start) && valid(w.end) && w.start!==w.end,"Invalid weekly range.");
    return {day:w.day,start:w.start,end:w.end,service:w.service ? normalizeServiceKey(text(w.service)) : ""};
  });
  const holidays=input.holidays ?? [];
  ensure(Array.isArray(holidays) && holidays.length<=366 && holidays.every(d=>typeof d==="string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d),"Invalid holiday date.");
  ensure(input.closed===undefined || typeof input.closed==="boolean","Invalid closure flag.");
  return {timezone,windows,holidays,closed:input.closed===true,closedUntil:input.closedUntil ? timestamp(input.closedUntil) : null};
}

export function isBranchOpen(schedule: Schedule | undefined, service:string, now=new Date()) {
  if (!schedule) return true;
  if (schedule.closed || (schedule.closedUntil && new Date(schedule.closedUntil)>now)) return false;
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:schedule.timezone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(now).map(p=>[p.type,p.value]));
  const date=[parts.year,parts.month,parts.day].join("-");
  if (schedule.holidays.includes(date)) return false;
  const day=new Date(date).getUTCDay();
  const time=parts.hour+":"+parts.minute;
  const specific=schedule.windows.filter(w=>w.service===normalizeServiceKey(service));
  const ranges=specific.length?specific:schedule.windows.filter(w=>!w.service);
  return !ranges.length || ranges.some(w=>w.start<w.end ? day===w.day && time>=w.start && time<w.end :
    (day===w.day && time>=w.start) || (day===(w.day+1)%7 && time<w.end));
}

operation("post","/branches/:branchId/schedule","schedule.edit",async ({tenantId,branchId,session,body})=>{
  const schedule=parseSchedule(body);
  await Branch.updateOne({tenantId,_id:branchId},{$set:{schedule}},{session});
  return schedule;
});
operation("get","/branches/:branchId/schedule","schedule.read",async ({tenantId,branchId,session})=>
  Branch.findOne({tenantId,_id:branchId}).select("schedule").session(session));

export async function branchAccepts(serviceName:string, locations: any[]) {
  const scope=currentTenantScope();
  if (!scope?.tenantId) return true; // Legacy storefront
  if (scope.branchIds.length!==1) return false;
  const service=normalizeServiceKey(serviceName);
  const tenant=await Tenant.findOne({tenantId:scope.tenantId,status:"ACTIVE"}).lean();
  if (!tenant?.services.some(s=>normalizeServiceKey(s)===service) || !["ACTIVE","TRIAL"].includes(tenant.subscriptionStatus)
      || termExpired(tenant)) return false;
  if (tenant.planId) {
    const plan=await SubscriptionPlan.findOne({_id:tenant.planId,active:true}).lean();
    if (!plan?.services.some(s=>normalizeServiceKey(s)===service)) return false;
  }
  const branch=await Branch.findOne({_id:scope.branchIds[0],tenantId:scope.tenantId,status:"ACTIVE"}).lean();
  if (!branch || !isBranchOpen(branch.schedule,service)) return false;
  return locations.length>0 && locations.every(location=>{
    const hasPoint=location?.latitude!=null || location?.longitude!=null;
    if (hasPoint && !isCoordinates(location)) return false;
    return evaluateBranchCoverage({branchLocation:branch.location,serviceability:branch.config?.serviceability,service,
      customerLocation:hasPoint?location:undefined,pincode:String(location?.pincode??"")}).available;
  });
}
