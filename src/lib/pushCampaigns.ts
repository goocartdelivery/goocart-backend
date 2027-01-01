import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { Branch, Tenant, DeviceToken, Notification, Order, ServiceOrder, PushCampaign, User } from "../models.js";
import { sendExpoMessagesSafely } from "./push.js";

const expo = new Expo();
const batchSize = 100;

export async function audienceUsers(campaign: {audience:string,tenantId?:string,branchId?:unknown,appType?:string,cooldownHours?:number}): Promise<any[]> {
  const {audience,tenantId,branchId,appType="customer",cooldownHours}=campaign;
  // Keep campaign eligibility aligned with the admin audience count and with
  // the rest of the notification system. Some legacy accounts use a status
  // other than ACTIVE (for example VERIFIED/ONBOARDING) but are still valid
  // recipients; only suspended accounts must be excluded.
  const base:Record<string,unknown>={role:"CUSTOMER",status:{$ne:"SUSPENDED"},promotionsEnabled:{$ne:false}};
  if (!["customer","vendor","partner"].includes(appType) || (branchId && !tenantId)) return [];
  if (tenantId && !await Tenant.exists({tenantId,status:"ACTIVE"})) return [];
  if (branchId && !await Branch.exists({tenantId,_id:branchId,status:"ACTIVE"})) return [];
  if (appType==="customer") {
    // Customer campaign scope is owned by the customer's tenant/branch
    // assignment, not by whether that customer has already placed an order.
    // The previous implementation only applied tenant/branch through the
    // order-history branch below, which made an ALL campaign resolve to zero
    // recipients for newly onboarded customers with no order in that branch.
    if (tenantId) base.tenantId=tenantId;
    if (branchId) base.branchId=branchId;

    // Legacy customers may not have been backfilled with tenantId/branchId,
    // but an order already scoped to this branch is an authoritative
    // relationship. Keep those customers eligible without making unscoped
    // platform users visible to a franchise campaign.
    if (tenantId && branchId) {
      const orderFilter = {
        tenantId,
        branchId,
        status: { $nin: ["CANCELLED", "CANCELLED_BY_ADMIN", "CANCELLED_BY_CUSTOMER", "VENDOR_REJECTED", "AUTO_CANCELLED"] },
      };
      const historyIds = [...await Order.distinct("customerId", orderFilter), ...await ServiceOrder.distinct("customerId", orderFilter)];
      base.$or = [{ tenantId, branchId }, { _id: { $in: historyIds } }];
      delete base.tenantId;
      delete base.branchId;
    }
  } else {
    base.role=appType==="vendor"?{$in:["VENDOR_OWNER","VENDOR_MANAGER","VENDOR_STAFF"]}:"DELIVERY_PARTNER";
    base.status={$ne:"SUSPENDED"};
    if (tenantId) base.tenantId=tenantId;
    if (branchId) base.$or=[{branchId},{assignedBranchIds:branchId}];
  }
  if (cooldownHours) {
    const recent=await Notification.distinct("userId",{channel:"PROMOTIONAL",createdAt:{$gte:new Date(Date.now()-cooldownHours*3600000)}});
    base.$and=[{_id:{$nin:recent}}];
  }
  if (audience === "NEW_30_DAYS") base.createdAt = { $gte: new Date(Date.now() - 30 * 86400000) };
  if (appType==="customer" && (audience==="WITH_ORDERS" || audience==="NO_ORDERS")) {
    const filter={...(tenantId?{tenantId}:{}),...(branchId?{branchId}:{}),status:{$nin:["CANCELLED","CANCELLED_BY_ADMIN","CANCELLED_BY_CUSTOMER","VENDOR_REJECTED","AUTO_CANCELLED"]}};
    const ids=[...await Order.distinct("customerId",filter),...await ServiceOrder.distinct("customerId",filter)];
    if (audience==="NO_ORDERS") {
      base._id={$nin:ids};
    } else {
      base._id={$in:ids};
      delete base.$or;
    }
  }
  return User.find(base, { _id: 1 }).lean();
}

export async function sendPushCampaign(campaignId: unknown, alreadyClaimed = false): Promise<void> {
  const campaign: any = alreadyClaimed
    ? await PushCampaign.findOne({ _id: campaignId, status: "SENDING" }).lean()
    : await PushCampaign.findOneAndUpdate(
      { _id: campaignId, status: { $in: ["DRAFT", "SCHEDULED", "PAUSED"] } },
      { $set: { status: "SENDING", lastError: null } },
      { new: true },
    ).lean();
  if (!campaign) return;

  try {
    const users = await audienceUsers(campaign);
    const userIds = users.map((user) => user._id);
    const tokens = userIds.length
      ? await DeviceToken.find({ userId: { $in: userIds }, appType: campaign.appType ?? "customer", active: { $ne: false } }).lean()
      : [];
    const valid = [...new Map(
      tokens
        .filter((token) => Expo.isExpoPushToken(token.token))
        .map((token) => [token.token, token]),
    ).values()];
    const data = {
      type: "PROMOTIONAL_CAMPAIGN",
      campaignId: String(campaign._id),
      imageUrl: campaign.imageUrl || undefined,
      offerTitle: campaign.offerTitle || undefined,
      offerDescription: campaign.offerDescription || undefined,
      offerCode: campaign.offerCode || undefined,
      deepLink: campaign.deepLink || undefined,
    };

    let accepted = 0;
    let failed = tokens.length - valid.length;
    for (let offset = 0; offset < valid.length; offset += batchSize) {
      const current = valid.slice(offset, offset + batchSize);
      const messages: ExpoPushMessage[] = current.map((token) => ({
        to: token.token,
        sound: "default",
        priority: "high",
        title: campaign.title,
        body: campaign.body,
        data,
        channelId: "promotions",
        ...(campaign.imageUrl ? { richContent: { image: campaign.imageUrl } } : {}),
      } as ExpoPushMessage));
      if (process.env.GOOCART_QA === "1") throw new Error("External push disabled during QA");
      const tickets = await sendExpoMessagesSafely(messages);
      for (const ticket of tickets) ticket.status === "ok" ? accepted++ : failed++;
    }

    const notifications = users.map((user) => ({
      userId: user._id,
      title: campaign.title,
      body: campaign.body,
      data,
      channel: "PROMOTIONAL",
    }));
    for (let i = 0; i < notifications.length; i += 1000) {
      await Notification.insertMany(notifications.slice(i, i + 1000), { ordered: false });
    }

    await PushCampaign.updateOne({ _id: campaign._id, status: "SENDING" }, { $set: {
      status: "SENT",
      targetUsers: users.length,
      acceptedByExpo: accepted,
      failed,
      sentAt: new Date(),
      lastError: null,
    } });
  } catch (error) {
    await PushCampaign.updateOne({ _id: campaign._id }, { $set: { status: "FAILED", lastError: error instanceof Error ? error.message.slice(0, 500) : "Push send failed" } });
  }
}

export async function processDuePushCampaigns(): Promise<void> {
  const due = await PushCampaign.find({ status: "SCHEDULED", scheduledAt: { $lte: new Date() } }, { _id: 1 }).limit(10).lean();
  for (const row of due) void sendPushCampaign(row._id);
}

export function startPushCampaignWorker(): NodeJS.Timeout {
  const poll = () => void processDuePushCampaigns().catch((error) => console.error("Push campaign scheduler failed:", error));
  poll();
  return setInterval(poll, 30_000).unref();
}
