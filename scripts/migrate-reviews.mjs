import { connectDb, disconnectDb } from "../dist/lib/db.js";
import { Review } from "../dist/models.js";

await connectDb();
await Review.createCollection().catch((error) => {
  if (error?.codeName !== "NamespaceExists" && error?.code !== 48) throw error;
});
await Review.syncIndexes();
console.log("Review collection and indexes are ready.");
await disconnectDb();
