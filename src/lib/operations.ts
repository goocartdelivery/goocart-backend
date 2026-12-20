import mongoose, { type ClientSession, Types } from "mongoose";
import { Router } from "express";
import { AuditLog, Branch, Role, Tenant } from "../models.js";
import { fail, ok } from "./http.js";
import { type AuthedRequest } from "./auth.js";

export const operations = Router();
export class OperationError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function ensure(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw new OperationError(status, status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : "INVALID_INPUT", message);
}
export function text(v: unknown, limit = 128): string {
  ensure(typeof v === "string" && v.trim() && v.trim().length <= limit, "Enter a valid text value.");
  return v.trim();
}
export function oid(v: unknown) {
  ensure(typeof v === "string" && /^[a-f0-9]{24}$/i.test(v), "Invalid record ID.");
  return new Types.ObjectId(v);
}
export function integer(v: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  ensure(typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max, "Amount or quantity is outside the allowed range.");
  return v;
}
export function timestamp(v: unknown): Date {
  const value = text(v, 40);
  const date = new Date(value);
  ensure(/T.*(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(date.getTime()), "Use a valid timestamp with a timezone.");
  return date;
}
export const grants = ["franchise.read","franchise.edit","documents.read","documents.submit","stock.read","stock.adjust","stock.transfer","stock.approve","homepage.read","homepage.edit","schedule.edit","schedule.read","finance.read"];
type Context = {
  tenantId: string; actor: any; tenant: any; body: Record<string, any>; params: Record<string,string>;
  session: ClientSession; branchId?: string; isSuper: boolean; query: AuthedRequest["query"];
};
type Handler = (context: Context) => Promise<unknown>;
// Branch admins can only access endpoints with an explicit verified branch in the URL.
// Approval, subscription and access administration are reserved to the platform owner.
export function operation(method: "get" | "post", path: string, access: string, handler: Handler) {
  operations[method]("/:tenantId" + path, async (req: AuthedRequest, res) => {
    try {
      const actor = req.user;
      if (!actor) return res.status(401).json(fail("AUTH_REQUIRED","Sign in to continue."));
      const tenantId = req.params.tenantId;
      const branchId = req.params.branchId;
      const isSuper = actor.role === "SUPER_ADMIN";
      const branchAdmin = actor.role === "BRANCH_ADMIN";
      ensure(isSuper || (access !== "super" && actor.tenantId === tenantId &&
        (actor.role === "FRANCHISE_ADMIN" || (branchAdmin && branchId && actor.assignedBranchIds.map(String).includes(branchId)))), "This action is outside your assigned scope.", 403);
      const result = await mongoose.connection.transaction(async session => {
        const tenant = await Tenant.findOne({ tenantId }).session(session).lean();
        ensure(tenant, "Franchise not found.", 404);
        if (branchId) ensure(await Branch.exists({ tenantId, _id: oid(branchId) }).session(session), "Branch not found.", 404);
        if (!isSuper && (actor.operationsRole || branchAdmin)) {
          const role = actor.operationsRole && await Role.findOne({ _id: actor.operationsRole, tenantId, active: true }).session(session).lean();
          ensure(role && role.permissions.includes(access), "Permission required.", 403);
        }
        const data = await handler({ actor, tenantId, tenant, session, branchId, isSuper, body: req.body ?? {}, params: req.params, query: req.query });
        if (method === "post" || path.endsWith("/download")) {
          const entityId = String((data as any)?._id ?? req.params.id ?? branchId ?? tenantId);
          await AuditLog.create([{ actorId: actor._id, actorRole: actor.role, action: method + ":" + path, tenantId, entityType: path.split("/")[1],
            entityId, changedFields: Object.keys(req.body ?? {}).slice(0,40), requestId: req.get("x-request-id") }], { session });
        }
        return data;
      });
      res.set("Cache-Control","no-store").json(ok(result));
    } catch (e: any) {
      if (e instanceof OperationError) return res.status(e.status).json(fail(e.code,e.message));
      if (e?.code === 11000) return res.status(409).json(fail("DUPLICATE","This operation was already recorded."));
      if (["CastError","ValidationError"].includes(e?.name)) return res.status(400).json(fail("INVALID_INPUT","Check the submitted fields."));
      console.error("operations", path, e?.name, e?.code);
      return res.status(500).json(fail("OPERATION_FAILED","The request could not be completed."));
    }
  });
}
