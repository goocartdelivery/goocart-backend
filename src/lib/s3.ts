import { randomUUID } from "node:crypto";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const BANNER_SERVICES = ["FOOD", "GROCERY", "VEGETABLES", "MART", "MEDICINE", "BIKE_TAXI", "PARCEL"] as const;
export type BannerServiceKey = (typeof BANNER_SERVICES)[number];

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

let client: S3Client | null = null;

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

function s3Client(): S3Client {
  if (client) return client;
  client = new S3Client({
    region: requireEnv("AWS_REGION"),
    credentials: {
      accessKeyId: requireEnv("AWS_ACCESS_KEY_ID"),
      secretAccessKey: requireEnv("AWS_SECRET_ACCESS_KEY"),
    },
    // If AWS_REGION is wrong for the bucket, retry against the region AWS returns
    // instead of failing with PermanentRedirect / "must be addressed using…".
    followRegionRedirects: true,
  });
  return client;
}

export function isBannerService(value: string): value is BannerServiceKey {
  return BANNER_SERVICES.includes(value as BannerServiceKey);
}

export function publicObjectUrl(key: string): string {
  const bucket = requireEnv("AWS_BUCKET");
  const region = requireEnv("AWS_REGION");
  return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

/** Read legacy commerce image files from the existing bucket for old API URLs. */
export async function getLegacyCommerceAsset(filename: string): Promise<{ buffer: Buffer; contentType: string } | null> {
  const bucket = requireEnv("AWS_BUCKET");
  const keys = [
    `commerce/assets/${filename}`,
    `assets/${filename}`,
    `catalog-assets/${filename}`,
    `uploads/${filename}`,
    filename,
  ];
  for (const key of keys) {
    try {
      const object = await s3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!object.Body) continue;
      return { buffer: Buffer.from(await object.Body.transformToByteArray()), contentType: object.ContentType || "application/octet-stream" };
    } catch (error) {
      const code = (error as { name?: string; $metadata?: { httpStatusCode?: number } })?.name;
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (code === "NoSuchKey" || code === "NotFound" || status === 404) continue;
      throw error;
    }
  }
  return null;
}

/**
 * Uploads a banner image buffer to S3 under banners/{service}/{uuid}.{ext}
 * and returns the public HTTPS URL stored on the Banner document.
 */
export async function uploadBannerImage(
  buffer: Buffer,
  contentType: string,
  service: BannerServiceKey,
): Promise<{ imageUrl: string; key: string }> {
  const mime = contentType.toLowerCase().split(";")[0]?.trim() || "";
  const ext = EXT_BY_MIME[mime];
  if (!ext) throw new Error("Unsupported image type. Use JPEG, PNG, WebP, or GIF.");

  const bucket = requireEnv("AWS_BUCKET");
  const key = `banners/${service}/${randomUUID()}.${ext}`;

  // No object ACL — many buckets use "Bucket owner enforced". Public read for
  // banners/* must come from the bucket policy (or CloudFront).
  await s3Client().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: buffer,
      ContentType: mime,
    }),
  );

  return { imageUrl: publicObjectUrl(key), key };
}

/** Uploads a vendor's business logo and returns its public HTTPS URL. */
export async function uploadVendorLogo(buffer: Buffer, contentType: string): Promise<{ imageUrl: string; key: string }> {
  const mime = contentType.toLowerCase().split(";")[0]?.trim() || "";
  const ext = EXT_BY_MIME[mime];
  if (!ext || mime === "image/gif") throw new Error("Unsupported logo image. Use JPEG, PNG, or WebP.");
  const bucket = requireEnv("AWS_BUCKET");
  const key = `vendor-logos/${randomUUID()}.${ext}`;
  await s3Client().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer, ContentType: mime }));
  return { imageUrl: publicObjectUrl(key), key };
}

/** Uploads an Admin-managed catalog or profile image and returns its public URL. */
export async function uploadCatalogImage(buffer: Buffer, contentType: string, scope = "general"): Promise<{ imageUrl: string; key: string }> {
  const mime = contentType.toLowerCase().split(";")[0]?.trim() || "";
  const ext = EXT_BY_MIME[mime];
  if (!ext || mime === "image/gif") throw new Error("Unsupported image. Use JPEG, PNG, or WebP.");
  const safeScope = scope.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40) || "general";
  const bucket = requireEnv("AWS_BUCKET");
  const key = `catalog-assets/${safeScope}/${randomUUID()}.${ext}`;
  await s3Client().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: buffer, ContentType: mime }));
  return { imageUrl: publicObjectUrl(key), key };
}
