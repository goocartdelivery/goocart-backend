import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { DeviceToken, Notification, Order, PushCampaign, User } from "../models.js";

const expo = new Expo();
const batchSize = 100;

async function audienceUsers(audience: string): Promise<any[]> {
  const base: Record<string, unknown> = { role: "CUSTOMER", status: { $ne: "SUSPENDED" } };
  if (audience === "NEW_30_DAYS") base.createdAt = { $gte: new Date(Date.now() - 30 * 86400000) };
  if (audience === "WITH_ORDERS" || audience === "NO_ORDERS") {
    const customerIds = await Order.distinct("customerId", { status: { $nin: ["CANCELLED_BY_ADMIN", "CANCELLED_BY_CUSTOMER", "VENDOR_REJECTED", "AUTO_CANCELLED"] } });
    base._id = audience === "WITH_ORDERS" ? { $in: customerIds } : { $nin: customerIds };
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
    const users = await audienceUsers(campaign.audience);
    const userIds = users.map((user) => user._id);
    const tokens = userIds.length
      ? await DeviceToken.find({ userId: { $in: userIds }, appType: "customer", active: { $ne: false } }).lean()
      : [];
    const valid = tokens.filter((token) => Expo.isExpoPushToken(token.token));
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
        title: campaign.title,
        body: campaign.body,
        data,
        channelId: "promotions",
        ...(campaign.imageUrl ? { richContent: { image: campaign.imageUrl } } : {}),
      } as ExpoPushMessage));
      const tickets = await expo.sendPushNotificationsAsync(messages);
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
