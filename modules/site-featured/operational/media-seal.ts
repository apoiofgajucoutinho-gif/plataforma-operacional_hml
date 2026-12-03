import sharp from "sharp";
import { digest, need } from "../integration/generation-v1/canonical";
import type { MediaSealer } from "./gateway";

/** Decode before approval; never fetch arbitrary URLs supplied by a user. */
export const sealFeaturedMedia: MediaSealer = async draft => {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(draft.image);
  need(match, "MEDIA_SOURCE_NOT_ALLOWED");
  const bytes = Buffer.from(match[2], "base64"), declared = match[1];
  need(bytes.toString("base64") === match[2], "MEDIA_ENCODING_INVALID");
  need(bytes.byteLength <= 262144, "MEDIA_LIMIT");
  const decoder = sharp(bytes, { limitInputPixels: 4194304, animated: false, failOn: "warning" });
  const meta = await decoder.metadata();
  need(meta.width && meta.height && meta.width <= 2048 && meta.height <= 2048 && (meta.pages || 1) === 1, "MEDIA_DIMENSIONS_INVALID");
  const contentType = ({ png: "image/png", jpeg: "image/jpeg", webp: "image/webp" } as Record<string, string>)[meta.format || ""];
  need(contentType === declared, "MEDIA_CONTENT_TYPE_CHANGED");
  await decoder.raw().toBuffer(); // Full decode, not metadata/header validation alone.
  const sha256 = digest(bytes), ext = contentType === "image/jpeg" ? "jpg" : contentType.split("/")[1];
  return { row: { path: "/assets/destaques/" + sha256 + "." + ext, sha256, byteLength: bytes.byteLength, contentType }, base64: bytes.toString("base64") };
};
