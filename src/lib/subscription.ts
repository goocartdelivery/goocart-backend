// A grace period only extends the paid-through date when explicitly authorized.
// This check never overrides a suspended or cancelled status.
export function termExpired(tenant:{subscriptionEndsAt?:Date|null;subscriptionGraceEndsAt?:Date|null},now=new Date()){
  return Boolean(tenant.subscriptionEndsAt && tenant.subscriptionEndsAt<=now &&
    (!tenant.subscriptionGraceEndsAt || tenant.subscriptionGraceEndsAt<=now));
}
