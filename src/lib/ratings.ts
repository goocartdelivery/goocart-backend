import type { Types } from "mongoose";
import { Fresh365Delivery, OrderRating, Review, ServiceOrder } from "../models.js";

export type RatingSummary = {
  rating: number;
  ratingCount: number;
  foodRating?: number;
  foodRatingCount?: number;
};

const rounded = (value: number | null | undefined) => value == null ? 0 : Math.round(value * 10) / 10;

/** Calculate vendor and food ratings from submitted order reviews. */
export async function getRestaurantRatingSummaries(ids: Types.ObjectId[]): Promise<Map<string, RatingSummary>> {
  const summaries = new Map<string, RatingSummary>();
  if (!ids.length) return summaries;

  const rows = await OrderRating.aggregate([
    { $match: { restaurantId: { $in: ids } } },
    { $group: {
      _id: "$restaurantId",
      rating: { $avg: "$restaurantStars" },
      ratingCount: { $sum: 1 },
      foodRating: { $avg: "$foodStars" },
      foodRatingCount: { $sum: 1 },
    } },
  ]).option({ maxTimeMS: 8000 });

  for (const row of rows) {
    summaries.set(String(row._id), {
      rating: rounded(row.rating),
      ratingCount: row.ratingCount,
      foodRating: rounded(row.foodRating),
      foodRatingCount: row.foodRatingCount,
    });
  }
  return summaries;
}

/** Calculate delivery partner ratings from submitted partner reviews only. */
export async function getPartnerRatingSummaries(ids: Types.ObjectId[]): Promise<Map<string, RatingSummary>> {
  const summaries = new Map<string, RatingSummary>();
  if (!ids.length) return summaries;
  const [food, serviceJobs, freshDeliveries] = await Promise.all([
    OrderRating.find({ partnerId: { $in: ids }, deliveryPartnerStars: { $gte: 1 } }, { partnerId: 1, deliveryPartnerStars: 1 }).lean(),
    ServiceOrder.find({ partnerId: { $in: ids }, status: { $in: ["DELIVERED", "COMPLETED"] } }, { _id: 1, partnerId: 1 }).lean(),
    Fresh365Delivery.find({ partnerId: { $in: ids }, status: "DELIVERED" }, { _id: 1, partnerId: 1 }).lean(),
  ]);
  const serviceByOrder = new Map(serviceJobs.map((row: any) => [String(row._id), String(row.partnerId)]));
  const freshByDelivery = new Map(freshDeliveries.map((row: any) => [String(row._id), String(row.partnerId)]));
  const [serviceReviews, freshReviews] = await Promise.all([
    serviceByOrder.size ? Review.find({ subjectType: "SERVICE_ORDER", subjectId: { $in: [...serviceByOrder.keys()] }, status: "APPROVED" }, { subjectId: 1, stars: 1 }).lean() : [],
    freshByDelivery.size ? Review.find({ subjectType: "FRESH365_DELIVERY", subjectId: { $in: [...freshByDelivery.keys()] }, status: "APPROVED" }, { subjectId: 1, stars: 1 }).lean() : [],
  ]);
  const starsByPartner = new Map<string, number[]>();
  const add = (id: unknown, value: unknown) => {
    const key = String(id ?? "");
    const stars = Number(value);
    if (!key || !Number.isInteger(stars) || stars < 1 || stars > 5) return;
    const values = starsByPartner.get(key) ?? [];
    values.push(stars);
    starsByPartner.set(key, values);
  };
  for (const row of food as any[]) add(row.partnerId, row.deliveryPartnerStars);
  for (const row of serviceReviews as any[]) add(serviceByOrder.get(String(row.subjectId)), row.stars);
  for (const row of freshReviews as any[]) add(freshByDelivery.get(String(row.subjectId)), row.stars);
  for (const [id, values] of starsByPartner) summaries.set(id, { rating: rounded(values.reduce((sum, stars) => sum + stars, 0) / values.length), ratingCount: values.length });
  return summaries;
}

export async function getPartnerRatingSummary(id: Types.ObjectId): Promise<RatingSummary> {
  return (await getPartnerRatingSummaries([id])).get(String(id)) ?? { rating: 0, ratingCount: 0 };
}
