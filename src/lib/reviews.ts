import { FoodItem, Product, Review } from "../models.js";

export const REVIEW_STATUSES = ["PENDING", "APPROVED", "REJECTED", "HIDDEN"] as const;

export function reviewDTO(review: any) {
  return {
    id: String(review._id),
    subjectType: review.subjectType,
    subjectId: String(review.subjectId),
    productId: review.productId ? String(review.productId) : null,
    service: review.service ?? null,
    customerId: String(review.customerId),
    stars: review.stars,
    description: review.description ?? "",
    tags: review.tags ?? [],
    photos: review.photos ?? [],
    status: review.status,
    helpfulCount: review.helpfulCount ?? 0,
    reportCount: review.reportCount ?? 0,
    vendorResponse: review.vendorResponse ?? null,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

export async function recalculateProductRating(subjectId: unknown, productId?: unknown) {
  const id = productId ?? subjectId;
  const rows = await Review.aggregate([
    { $match: { subjectType: "PRODUCT", subjectId: id, status: "APPROVED" } },
    { $group: { _id: "$subjectId", rating: { $avg: "$stars" }, ratingCount: { $sum: 1 } } },
  ]);
  const rating = rows[0] ? Math.round(Number(rows[0].rating) * 10) / 10 : 0;
  const ratingCount = rows[0]?.ratingCount ?? 0;
  const [product, foodItem] = await Promise.all([
    Product.updateOne({ _id: id }, { $set: { rating, ratingCount } }),
    FoodItem.updateOne({ _id: id }, { $set: { rating, ratingCount } }),
  ]);
  return { rating, ratingCount, updated: product.matchedCount + foodItem.matchedCount };
}

export async function loadReviewSubjectName(review: any) {
  if (review.subjectType !== "PRODUCT") return null;
  const [product, food] = await Promise.all([
    Product.findById(review.subjectId, { name: 1 }).lean(),
    FoodItem.findById(review.subjectId, { name: 1 }).lean(),
  ]);
  return product?.name ?? food?.name ?? null;
}
