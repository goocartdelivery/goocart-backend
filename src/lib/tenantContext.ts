import { AsyncLocalStorage } from "node:async_hooks";

export type TenantRequestScope = {
  tenantId: string | null;
  role: string;
  branchIds: string[];
  userId?: string;
  vendorId?: string;
  authorizedCustomerIds?: string[];
  legacyOnly?: boolean;
};

const storage = new AsyncLocalStorage<TenantRequestScope>();

export function runWithTenantScope<T>(scope: TenantRequestScope, callback: () => T): T {
  return storage.run(scope, callback);
}

export function currentTenantScope(): TenantRequestScope | undefined {
  return storage.getStore();
}

/**
 * Temporarily allow reading customer profiles whose IDs were obtained from
 * already tenant-scoped orders. This keeps global customer accounts global
 * while limiting franchise visibility to customers with an in-scope order.
 */
export async function runWithAuthorizedCustomerIds<T>(ids: string[], callback: () => Promise<T>): Promise<T> {
  const scope = storage.getStore();
  if (!scope) return callback();
  const authorizedCustomerIds = [...new Set([...(scope.authorizedCustomerIds ?? []), ...ids.map(String)])];
  return storage.run({ ...scope, authorizedCustomerIds }, callback);
}
