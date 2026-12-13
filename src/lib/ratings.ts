import type { Types } from "mongoose";
import { OrderRating } from "../models.js";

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

  const rows = await OrderRating.aggregate([
    { $match: { partnerId: { $in: ids }, deliveryPartnerStars: { $gte: 1 } } },
    { $group: {
      _id: "$partnerId",
      rating: { $avg: "$deliveryPartnerStars" },
      ratingCount: { $sum: 1 },
    } },
  ]).option({ maxTimeMS: 8000 });

  for (const row of rows) {
    summaries.set(String(row._id), { rating: rounded(row.rating), ratingCount: row.ratingCount });
  }
  return summaries;
}

export async function getPartnerRatingSummary(id: Types.ObjectId): Promise<RatingSummary> {
  return (await getPartnerRatingSummaries([id])).get(String(id)) ?? { rating: 0, ratingCount: 0 };
}
