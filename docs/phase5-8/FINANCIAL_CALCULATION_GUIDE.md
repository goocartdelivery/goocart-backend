# Financial calculation guide

New journal amounts are integer paise in INR. Legacy bill inputs use rupees. The posting helper rejects amounts with unsupported precision, duplicate references within a tenant and equal debit and credit accounts. One row records the same positive amount on both sides. Application guards block ordinary edits and deletions. Separate database permissions are still required for stronger immutability.

## Order and cash flow

1. Record the eligible order once. Online orders require a matching completed intent, payment, customer and amount. COD requires a delivered order or completed ride with a partner.
2. On COD collection debit the partner cash account and credit expected cash. A requested deposit reserves outstanding cash. Approval records the deposit and reduces the balance held by the partner.
3. The remaining refundable online amount equals gross minus posted refunds minus pending holds. A request reserves the amount. Rejection releases it. Approval needs a linked external refund and a matched processed event to close it.
4. The report distinguishes reserved money from confirmed money. Review discrepancies through the exception queue. A resolution note never changes monetary values.

## Franchise agreements and statements

Amounts used for tiers, fixed components and bounds are paise. An agreement has a service, optional branch, effective interval, basis and ascending tiers starting at zero. Branch terms take precedence over tenant terms. Use the most recent start date in effect when the order was created. ITEMS uses item total. NET_ITEMS subtracts recorded coupon and restaurant discounts. DELIVERY and FARE use the corresponding recorded field. Missing or unsuitable values require review.

Pick the largest qualifying from amount. Multiply the basis by rateBps, divide by 10,000 and round half up to a paisa. Add fixedPaise. Enforce minimum and maximum and reject a share above its basis. For the synthetic 10,000 paise test, 750 basis points yields 750 paise. These are test inputs, never production defaults.

Only eligible completed, posted orders with cleared COD and no refunds or held amounts enter these statements. Recording an external payment writes the eligible order allocations. Rejection releases the order references. Later refunds raise a reconciliation issue. An automatic revised settlement is still pending.

## Scope limits

Manual vendor and partner allocations append tenant journal rows. Existing vendor item commission and partner delivery shares remain separate from franchise terms. Do not add the customer total to a vendor payable. A return of money to a customer still needs an independently confirmed provider reference. Promotional credits support manual issues, debits and exact once-only debit reversals. Checkout redemption and provider-funded cash balances remain out of scope for the current code.
