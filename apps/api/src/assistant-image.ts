import sharp from "sharp";
import { randomInt } from "node:crypto";
import { assistantImageBytes, assistantImagePixels } from "../../../packages/contracts/src/assistant.ts";
import { aiError } from "./assistant-model.ts";

function matchesStaticFormat(bytes: Buffer, format: string) {
  if (format === "jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (format === "webp") return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
  // libpng can decode only the first frame of an animated PNG.
  for (let offset = 8; offset + 12 <= bytes.length; offset += 12 + bytes.readUInt32BE(offset)) {
    const chunk = bytes.toString("ascii", offset + 4, offset + 8);
    if (chunk === "acTL") return false;
    if (chunk === "IDAT") return true;
  }
  return false;
}

export async function validateAssistantImage(url: string) {
  const prefix = /^data:image\/(jpeg|png|webp);base64,/.exec(url);
  if (!prefix) throw aiError("请发送 JPEG、PNG 或 WebP 图片。");
  const raw = url.slice(prefix[0].length);
  const bytes = Buffer.from(raw, "base64");
  if (!bytes.length || bytes.length > assistantImageBytes || bytes.toString("base64") !== raw)
    throw aiError("图片数据无效或超过 8 MB，请重新选择。");
  try {
    if (!matchesStaticFormat(bytes, prefix[1]!)) throw new Error();
    const image = sharp(bytes, { limitInputPixels: assistantImagePixels, failOn: "warning" });
    const meta = await image.metadata();
    if (meta.format !== prefix[1] || (meta.pages ?? 1) > 1) throw new Error();
    // Decode under the pixel limit, but send the original bytes.
    await image.resize(32, 32).raw().toBuffer();
  } catch {
    throw aiError("图片损坏、格式不符或过大，请选择 2500 万像素以内的静态图片。");
  }
}

export async function visionChallenge() {
  const colors = ["red", "green", "blue", "yellow"];
  const sequence = Array.from({ length: 4 }, () => colors.splice(randomInt(colors.length), 1)[0]!);
  const blocks = sequence.map((color, i) => `<rect x="${i * 100}" width="100" height="100" fill="${color}"/>`).join("");
  const png = await sharp(Buffer.from(`<svg width="400" height="100" xmlns="http://www.w3.org/2000/svg">${blocks}</svg>`)).png().toBuffer();
  return {
    image: "data:image/png;base64," + png.toString("base64"),
    answer: sequence.join(""),
    question: "按从左到右顺序写出图中四块颜色，只输出英文颜色名称，用空格分开。"
  };
}
