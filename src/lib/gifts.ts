export function validateGiftTiers(raw:unknown) {
  if (!Array.isArray(raw) || raw.length<1 || raw.length>100) throw new Error("Configure 1 to 100 reward tiers.");
  let last=0;
  for (const row of raw) {
    const ml=Number(row?.bottleSizeMl), minimum=Number(row?.minimumOrder);
    if (!Number.isSafeInteger(ml)||ml<1) throw new Error("Use a positive whole number of millilitres.");
    if (!Number.isSafeInteger(minimum)||minimum<=last) throw new Error("Minimum order amounts must be positive and strictly increasing.");
    if (!Number.isSafeInteger(row?.quantity??1) || (row?.quantity??1)<1 || (row?.quantity??1)>100) throw new Error("Invalid reward quantity.");
    last=minimum;
  }
}
export function giftProgress(banners:any[],restaurantId:string,subtotal:number){
  for(const banner of banners){
    const selected=(banner.giftRestaurantIds??[]).map(String);
    if (selected.length && !selected.includes(restaurantId)) continue;
    const options=(banner.giftTiers??[]).flatMap((tier:any)=>{
      const gift=tier.gifts?.find((g:any)=>String(g.restaurantId)===restaurantId);
      if(!gift && !selected.length) return [];
      return [{minimumOrder:tier.minimumOrder,bottleSizeMl:tier.bottleSizeMl,quantity:tier.quantity??1,
        foodItemId:gift?.foodItemId??null,variantKey:gift?.variantKey??null}];
    }).sort((a:any,b:any)=>a.minimumOrder-b.minimumOrder);
    if(!options.length) continue;
    const applied=options.filter((t:any)=>t.minimumOrder<=subtotal).at(-1)??null;
    const next=options.find((t:any)=>t.minimumOrder>subtotal)??null;
    return {campaignId:banner._id,applied,next,remaining:next?next.minimumOrder-subtotal:null};
  }
  return {campaignId:null,applied:null,next:null,remaining:null};
}
