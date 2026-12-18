export type SettlementFrequency = "PER_ORDER" | "DAILY" | "WEEKLY";

export function orderDeliveredAt(order: any): Date {
  const event = (order.statusHistory ?? []).find((item: any) => item.status === "DELIVERED");
  return event?.at ? new Date(event.at) : new Date(order.updatedAt ?? order.createdAt);
}

export function financialsForVendorOrders(orders: any[], defaultCommissionPercent: number | ((order: any) => number)) {
  return orders.map((order) => {
    const bill = order.bill ?? {};
    const merchandiseValue = Math.max(0, Number(bill.itemTotal ?? 0));
    const discounts = Math.max(0, Number(bill.restaurantDiscount ?? 0) + Number(bill.couponDiscount ?? 0));
    const payoutBase = Math.max(0, merchandiseValue - discounts);
    const configuredPercent = typeof defaultCommissionPercent === "function" ? Number(defaultCommissionPercent(order)) : Number(defaultCommissionPercent);
    const savedPercent = bill.vendorCommissionPercent ?? order.restaurantCommissionPercent;
    const storedCommission = Math.max(0, Number(bill.vendorCommission ?? 0));
    const hasRateSnapshot = savedPercent !== undefined && savedPercent !== null && Number.isFinite(Number(savedPercent));
    const commissionPercent = hasRateSnapshot
      ? Number(savedPercent)
      : storedCommission > 0 && merchandiseValue > 0
        ? storedCommission * 100 / merchandiseValue
        : Number.isFinite(configuredPercent) ? configuredPercent : 0;
    // Older order documents received schema defaults of 0 for commission
    // and payable. Treat those as legacy estimates when there is no saved
    // rate; a new explicit 0% commission is retained via vendorCommissionPercent.
    const hasSnapshot = bill.vendorCommission !== undefined && bill.vendorPayable !== undefined
      && (hasRateSnapshot || storedCommission > 0 || merchandiseValue === 0);
    const commission = hasSnapshot ? storedCommission : Math.round(merchandiseValue * commissionPercent / 100);
    const payable = hasSnapshot ? Math.max(0, Number(bill.vendorPayable ?? 0)) : Math.max(0, payoutBase - commission);
    const paid = Math.min(payable, Math.max(0, Number(bill.settlementPaid ?? 0)));
    return {
      orderId: String(order._id), orderNumber: String(order.orderNumber), deliveredAt: orderDeliveredAt(order).toISOString(),
      merchandiseValue, discounts, commissionPercent, commission, payable, paid, pending: Math.max(0, payable - paid),
      estimated: !hasSnapshot,
    };
  });
}

/** Date grouping uses the Indian business calendar, including Monday weeks. */
export function settlementPeriod(date: Date, frequency: SettlementFrequency): { key: string; start: Date; end: Date } {
  const shifted = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  shifted.setUTCHours(0, 0, 0, 0);
  const dayStart = new Date(shifted.getTime() - 5.5 * 60 * 60 * 1000);
  if (frequency === "PER_ORDER") return { key: dayStart.toISOString(), start: dayStart, end: new Date(dayStart.getTime() + 86_400_000) };
  if (frequency === "DAILY") return { key: shifted.toISOString().slice(0, 10), start: dayStart, end: new Date(dayStart.getTime() + 86_400_000) };
  const weekday = shifted.getUTCDay();
  shifted.setUTCDate(shifted.getUTCDate() - ((weekday + 6) % 7));
  const start = new Date(shifted.getTime() - 5.5 * 60 * 60 * 1000);
  const next = new Date(shifted.getTime());
  next.setUTCDate(next.getUTCDate() + 7);
  return { key: next.toISOString().slice(0, 10), start, end: new Date(next.getTime() - 5.5 * 60 * 60 * 1000) };
}
