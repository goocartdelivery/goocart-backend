import type { Server as HttpServer } from "node:http";
import { Server, Socket } from "socket.io";
import { userFromToken } from "./auth.js";
import { Branch, Order, Restaurant, Tenant } from "../models.js";
import { corsOrigin } from "./cors.js";
import { currentTenantScope } from "./tenantContext.js";

// --- Room naming (spec section 39) -----------------------------------------
// customer:<customerId>   — that customer's own orders
// vendor:<restaurantId>   — every user (owner/manager/staff) of that vendor
// delivery:<partnerId>    — that delivery partner's own offers/assignments
// order:<orderId>         — anyone actively viewing one order's timeline/map
// admin                   — every admin, platform-wide

export const rooms = {
  customer: (id: string) => `customer:${id}`,
  vendor: (id: string) => `vendor:${id}`,
  delivery: (id: string) => `delivery:${id}`,
  order: (id: string) => `order:${id}`,
  admin: "admin",
  tenantAdmin: (tenantId: string) => `tenant-admin:${tenantId}`,
  branchAdmin: (branchId: string) => `branch-admin:${branchId}`,
  tenantConfig: (tenantId: string) => `tenant-config:${tenantId}`,
};

let io: Server | null = null;

type AuthedSocket = Socket & {
  data: { userId: string; role: string; vendorId: string | null; tenantId: string | null; branchIds: string[] };
};

const ADMIN_ROLES = ["SUPER_ADMIN", "OPERATIONS_ADMIN", "FINANCE_ADMIN", "SUPPORT_ADMIN", "MARKETING_ADMIN", "CITY_ADMIN"];

/**
 * A socket may only ever be in rooms that belong to the account it
 * authenticated as. There is no client-supplied room name that grants access
 * to someone else's data — every join below is computed server-side from the
 * verified session, and order:<id> is joined on request only after an
 * ownership check (see the "subscribe:order" handler).
 */
export function initRealtime(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: { origin: corsOrigin, credentials: true },
    // Mobile networks flap; a slightly longer ping window avoids spurious
    // reconnect storms on cellular data.
    pingInterval: 20_000,
    pingTimeout: 20_000,
  });

  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth?.token as string | undefined) ?? bearerFromHeader(socket);
      if (!token) return next(new Error("AUTH_REQUIRED"));
      const user = await userFromToken(token);
      if (!user) return next(new Error("AUTH_REQUIRED"));

      const s = socket as AuthedSocket;
      s.data.userId = String(user._id);
      s.data.role = user.role;
      s.data.vendorId = (user as any).vendorId ? String((user as any).vendorId) : null;
      s.data.tenantId = (user as any).tenantId ?? null;
      s.data.branchIds = (user as any).role === "BRANCH_ADMIN" ? ((user as any).assignedBranchIds ?? []).map(String) : [];
      if (s.data.tenantId) {
        const tenant: any = await Tenant.findOne({ tenantId: s.data.tenantId }, { status: 1 }).lean();
        if (!tenant || (tenant.status !== "ACTIVE" && ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF", "DELIVERY_PARTNER"].includes(user.role))) return next(new Error("TENANT_INACTIVE"));
      }
      if (user.role === "CUSTOMER" && socket.handshake.auth?.branchId) {
        const branch: any = await Branch.findById(String(socket.handshake.auth.branchId)).lean();
        const tenant = branch ? await Tenant.findOne({ tenantId: branch.tenantId }, { status: 1 }).lean() as any : null;
        if (branch?.status !== "ACTIVE" || tenant?.status !== "ACTIVE") return next(new Error("BRANCH_UNAVAILABLE"));
        // A customer account that has already been assigned to a franchise
        // cannot use a client-supplied socket branch from another franchise.
        // Location changes must first be resolved by the serviceability API;
        // the socket handshake is not an authority for tenant ownership.
        if ((user as any).tenantId && String((user as any).tenantId) !== String(branch.tenantId)) {
          return next(new Error("BRANCH_SCOPE_INVALID"));
        }
        s.data.tenantId = branch.tenantId;
        s.data.branchIds = [String(branch._id)];
      }
      next();
    } catch {
      next(new Error("AUTH_REQUIRED"));
    }
  });

  io.on("connection", (socket) => {
    const s = socket as AuthedSocket;
    void joinIdentityRooms(s);

    // A client viewing a specific order's tracking screen asks to join that
    // order's room. Authorization is re-checked here, not assumed from the
    // identity rooms above — a customer can only watch their own order.
    socket.on("subscribe:order", async (orderId: unknown, ack?: (ok: boolean) => void) => {
      const id = String(orderId ?? "");
      const authorized = id && (await mayWatchOrder(s, id));
      if (authorized) socket.join(rooms.order(id));
      ack?.(Boolean(authorized));
    });

    socket.on("unsubscribe:order", (orderId: unknown) => {
      socket.leave(rooms.order(String(orderId ?? "")));
    });
  });

  return io;
}

function bearerFromHeader(socket: Socket): string | null {
  const header = socket.handshake.headers.authorization;
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return null;
}

async function joinIdentityRooms(s: AuthedSocket): Promise<void> {
  if (s.data.tenantId) s.join(rooms.tenantConfig(s.data.tenantId));
  if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(s.data.role) && s.data.tenantId) {
    if (s.data.role === "FRANCHISE_ADMIN") s.join(rooms.tenantAdmin(s.data.tenantId));
    else for (const id of s.data.branchIds) s.join(rooms.branchAdmin(id));
    return;
  }
  if (ADMIN_ROLES.includes(s.data.role)) {
    s.join(rooms.admin);
    return;
  }
  if (s.data.role === "DELIVERY_PARTNER") {
    s.join(rooms.delivery(s.data.userId));
    return;
  }
  if (s.data.role === "VENDOR_OWNER" || s.data.role === "VENDOR_MANAGER" || s.data.role === "VENDOR_STAFF") {
    // Owners are matched by Restaurant.ownerUserId (may predate vendorId
    // existing); everyone else by their own vendorId field.
    const vendorId = s.data.vendorId ?? (await Restaurant.findOne({ ownerUserId: s.data.userId }, { _id: 1 }).lean().then((r) => (r ? String(r._id) : null)));
    if (vendorId) s.join(rooms.vendor(vendorId));
    return;
  }
  s.join(rooms.customer(s.data.userId));
}

async function mayWatchOrder(s: AuthedSocket, orderId: string): Promise<boolean> {
  if (ADMIN_ROLES.includes(s.data.role)) return true;
  const order: any = await Order.findById(orderId, { customerId: 1, partnerId: 1, restaurantId: 1, tenantId: 1, branchId: 1 }).lean().catch(() => null);
  if (!order) return false;
  if (s.data.role === "FRANCHISE_ADMIN") return Boolean(s.data.tenantId && order.tenantId === s.data.tenantId);
  if (s.data.role === "BRANCH_ADMIN") return Boolean(order.tenantId === s.data.tenantId && s.data.branchIds.includes(String(order.branchId)));
  if (String(order.customerId) === s.data.userId) return true;
  if (order.partnerId && String(order.partnerId) === s.data.userId) return true;
  if (s.data.role === "VENDOR_OWNER" || s.data.role === "VENDOR_MANAGER" || s.data.role === "VENDOR_STAFF") {
    const owns = await Restaurant.exists({ _id: order.restaurantId, ownerUserId: s.data.userId });
    if (owns || (s.data.vendorId && s.data.vendorId === String(order.restaurantId))) return true;
  }
  return false;
}

export function getIO(): Server | null {
  return io;
}

/** Broadcast the same event to every room an order's stakeholders live in. */
export function emitOrderUpdate(order: { _id: unknown; customerId: unknown; restaurantId: unknown; partnerId?: unknown }, event: string, payload: unknown) {
  if (!io) return;
  io.to(rooms.order(String(order._id))).emit(event, payload);
  io.to(rooms.customer(String(order.customerId))).emit(event, payload);
  io.to(rooms.vendor(String(order.restaurantId))).emit(event, payload);
  if (order.partnerId) io.to(rooms.delivery(String(order.partnerId))).emit(event, payload);
  io.to(rooms.admin).emit(event, payload);
  const scoped = order as typeof order & { tenantId?: unknown; branchId?: unknown };
  if (scoped.tenantId) io.to(rooms.tenantAdmin(String(scoped.tenantId))).emit(event, payload);
  if (scoped.branchId) io.to(rooms.branchAdmin(String(scoped.branchId))).emit(event, payload);
}

export function emitToPartner(partnerId: unknown, event: string, payload: unknown) {
  io?.to(rooms.delivery(String(partnerId))).emit(event, payload);
}

export function emitToVendor(restaurantId: unknown, event: string, payload: unknown) {
  io?.to(rooms.vendor(String(restaurantId))).emit(event, payload);
}

export function emitToCustomer(customerId: unknown, event: string, payload: unknown) {
  io?.to(rooms.customer(String(customerId))).emit(event, payload);
}

export function emitToAdmin(event: string, payload: unknown) {
  if (!io) return;
  io.to(rooms.admin).emit(event, payload);
  const scope = currentTenantScope();
  if (scope?.tenantId) {
    if (scope.role === "BRANCH_ADMIN") for (const branchId of scope.branchIds) io.to(rooms.branchAdmin(branchId)).emit(event, payload);
    else io.to(rooms.tenantAdmin(scope.tenantId)).emit(event, payload);
    io.to(rooms.tenantConfig(scope.tenantId)).emit("config:updated", payload);
  }
}

export function emitTenantUpdate(tenantId: string, event: string, payload: unknown) {
  if (!io) return;
  io.to(rooms.admin).emit(event, payload);
  io.to(rooms.tenantAdmin(tenantId)).emit(event, payload);
  io.to(rooms.tenantConfig(tenantId)).emit("config:updated", payload);
}

export function emitGlobalConfigUpdate(payload: unknown) {
  if (!io) return;
  io.to(rooms.admin).emit("platform:config", payload);
  io.emit("config:updated", payload);
}
