import { AsyncLocalStorage } from "node:async_hooks";

export type TenantRequestScope = {
  tenantId: string | null;
  role: string;
  branchIds: string[];
  userId?: string;
  vendorId?: string;
  legacyOnly?: boolean;
};

const storage = new AsyncLocalStorage<TenantRequestScope>();

export function runWithTenantScope<T>(scope: TenantRequestScope, callback: () => T): T {
  return storage.run(scope, callback);
}

export function currentTenantScope(): TenantRequestScope | undefined {
  return storage.getStore();
}
