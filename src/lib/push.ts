import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { DeviceToken, Notification } from "../models.js";

const expo = new Expo();

/**
 * Expo rejects a request when it contains tokens from different Expo
 * projects. Older customer builds can leave tokens from another project in
 * the same audience, so retry that specific validation failure per token.
 * Other provider errors are still surfaced to the caller.
 */
export async function sendExpoMessagesSafely(messages: ExpoPushMessage[]): Promise<any[]> {
  // Expo rejects a request containing the same token more than once. This can
  // happen when a customer has duplicate device-token rows after reinstalling
  // or signing in on multiple sessions. Keep the first message for each token.
  const uniqueMessages = [...new Map(messages.map((message) => [String(message.to), message])).values()];
  if (!uniqueMessages.length) return [];
  try {
    return await expo.sendPushNotificationsAsync(uniqueMessages);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/same project/i.test(message)) throw error;

    const tickets: any[] = [];
    for (const item of uniqueMessages) {
      try {
        tickets.push(...await expo.sendPushNotificationsAsync([item]));
      } catch (itemError) {
        tickets.push({
          status: "error",
          message: itemError instanceof Error ? itemError.message : "Push send failed",
          details: { error: "PushSendFailed" },
        });
      }
    }
    return tickets;
  }
}

/**
 * Best-effort push to every device a user is logged into. Failures are
 * logged, never thrown — a push provider outage must not fail the order
 * action that triggered the notification. The same message is also persisted
 * to the Notification collection so the app (and admin) have an in-app
 * history independent of whether the push itself was delivered.
 */
export async function notifyUser(userId: unknown, title: string, body: string, data: Record<string, unknown> = {}, channel = "GENERAL"): Promise<void> {
  try {
    await Notification.create({ userId, title, body, data, channel });
  } catch (e) {
    console.error("Failed to persist notification:", e instanceof Error ? e.message : e);
  }

  try {
    const tokens = await DeviceToken.find({ userId, active: { $ne: false } }).lean();
    const messagesByToken = new Map<string, ExpoPushMessage>();
    // Map channel to Android notification channel ID
    const androidChannel = channel === "VENDOR" ? "new-order"
      : channel === "DELIVERY" ? "delivery-offer-alert-v2"
      : "default";
    for (const t of tokens) {
      if (!Expo.isExpoPushToken(t.token)) continue;
      messagesByToken.set(t.token, {
        to: t.token,
        sound: "default",
        priority: "high",
        title,
        body,
        data,
        channelId: androidChannel,
        ...(channel === "DELIVERY" ? { categoryId: "delivery_offer" } : {}),
      } as ExpoPushMessage);
    }
    const messages = [...messagesByToken.values()];
    const tokenValues = messages.map((message) => String(message.to));
    if (!messages.length) return;

    const chunks = expo.chunkPushNotifications(messages);
    let i = 0;
    for (const chunk of chunks) {
      const receipts = await sendExpoMessagesSafely(chunk);
      for (const receipt of receipts) {
        const failedToken = tokenValues[i++];
        if (receipt.status !== "error") continue;
        console.error("Expo push error:", receipt.message, receipt.details);
        // DeviceNotRegistered means the app was uninstalled or the token
        // was rotated — deactivate it so future sends stop retrying it.
        if (receipt.details?.error === "DeviceNotRegistered" && failedToken) {
          await DeviceToken.updateOne({ token: failedToken }, { $set: { active: false } });
        }
      }
    }
  } catch (e) {
    console.error("Push delivery failed:", e instanceof Error ? e.message : e);
  }
}

export async function notifyUsers(userIds: unknown[], title: string, body: string, data: Record<string, unknown> = {}, channel = "GENERAL"): Promise<void> {
  await Promise.all(userIds.map((id) => notifyUser(id, title, body, data, channel)));
}
