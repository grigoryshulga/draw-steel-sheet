import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const readJson = (file) =>
  JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));

function readWebpInfo(data, label) {
  if (
    data.length < 30 ||
    data.subarray(0, 4).toString("ascii") !== "RIFF" ||
    data.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    throw new Error(`Not a WebP: ${label}`);
  }
  const chunk = data.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const hasAlpha = Boolean(data[20] & 0x10);
    const width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16));
    const height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16));
    return { width, height, hasAlpha };
  }
  if (chunk === "VP8 ") {
    if (data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) {
      throw new Error(`Invalid VP8 header: ${label}`);
    }
    const width = data.readUInt16LE(26) & 0x3fff;
    const height = data.readUInt16LE(28) & 0x3fff;
    return { width, height, hasAlpha: false };
  }
  if (chunk === "VP8L") {
    if (data[20] !== 0x2f) {
      throw new Error(`Invalid VP8L header: ${label}`);
    }
    const bits = data.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    const hasAlpha = Boolean((bits >> 28) & 1);
    return { width, height, hasAlpha };
  }
  throw new Error(`Unsupported WebP chunk (${chunk}): ${label}`);
}

const builder = readJson("src/generated/consumers/builder.json");
const kits = readJson("src/generated/consumers/kits.json").kits;
const codex = readJson("src/generated/rules/manifest.json").articles;
const catalogs = {
  class: builder.classes,
  ancestry: builder.ancestries,
  career: builder.careers,
  kit: kits,
};
const normalized = (name) =>
  name.trim().toLocaleLowerCase("ru").replace(/ё/g, "е");
const manifests = ["classes", "ancestries", "kits", "careers"].map(
  (name) => `docs/art/${name}-manifest.json`,
);
const entries = manifests
  .filter((file) => fs.existsSync(file))
  .flatMap(readJson);
const seen = new Set();
let webpDeliveryCount = 0;

const result = entries.map((entry) => {
  const { kind, name, src, origin, sourceUrl } = entry;
  const match = catalogs[kind]?.find(
    (item) => normalized(item.name) === normalized(name),
  );
  if (!match) throw new Error(`Unknown art subject: ${kind}: ${name}`);
  const key = `${kind}:${normalized(name)}`;
  if (seen.has(key)) throw new Error(`Duplicate art subject: ${key}`);
  seen.add(key);
  if (!/^\/art\/[a-z0-9/-]+\.png$/.test(src))
    throw new Error(`Invalid local PNG path: ${src}`);
  if (!["official", "generated"].includes(origin))
    throw new Error(`Missing art origin: ${key}`);
  if (origin === "official" && !sourceUrl?.startsWith("https://"))
    throw new Error(`Missing official source: ${key}`);

  const data = fs.readFileSync(path.join(root, "public", src));
  if (
    !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    throw new Error(`Not a PNG: ${src}`);
  const pngWidth = data.readUInt32BE(16);
  const pngHeight = data.readUInt32BE(20);
  if (!pngWidth || !pngHeight || ![4, 6].includes(data[25]))
    throw new Error(`PNG must have alpha: ${src}`);

  const deliverySrc = src
    .replace(/^\/art\//, "/art/delivery/")
    .replace(/\.png$/, ".webp");
  const deliveryFile = path.join(root, "public", deliverySrc);
  let outputSrc = src;
  let width = pngWidth;
  let height = pngHeight;
  if (fs.existsSync(deliveryFile)) {
    const webp = readWebpInfo(fs.readFileSync(deliveryFile), deliverySrc);
    if (!webp.width || !webp.height) {
      throw new Error(`Invalid WebP dimensions: ${deliverySrc}`);
    }
    outputSrc = deliverySrc;
    width = webp.width;
    height = webp.height;
    webpDeliveryCount += 1;
  }

  const thumbnailSrc = src
    .replace(/^\/art\//, "/art/previews/")
    .replace(/\.png$/, ".webp");
  const thumbnailFile = path.join(root, "public", thumbnailSrc);
  const hasThumbnail = fs.existsSync(thumbnailFile);
  if (hasThumbnail) {
    const preview = readWebpInfo(fs.readFileSync(thumbnailFile), thumbnailSrc);
    if (!preview.width || !preview.height) {
      throw new Error(`Invalid WebP preview dimensions: ${thumbnailSrc}`);
    }
  }

  const articleIds =
    kind === "kit"
      ? codex
          .filter(
            (a) =>
              a.chapter.startsWith("09.") &&
              normalized(a.title) === normalized(name),
          )
          .map((a) => a.id)
      : [match.articleId];
  if (articleIds.some((id) => !id) || !articleIds.length)
    throw new Error(`Missing Codex article: ${key}`);
  return {
    kind,
    name: match.name,
    src: outputSrc,
    ...(hasThumbnail ? { thumbnailSrc } : {}),
    width,
    height,
    origin,
    ...(sourceUrl ? { sourceUrl } : {}),
    credit:
      entry.credit ??
      (origin === "official"
        ? "© MCDM Productions, LLC · адаптация с AI"
        : "Создано для Стального листа с AI"),
    articleIds,
  };
});

const missing = Object.entries(catalogs).flatMap(([kind, items]) =>
  items
    .filter((item) => !seen.has(`${kind}:${normalized(item.name)}`))
    .map((item) => `${kind}: ${item.name}`),
);
if (process.argv.includes("--check") && missing.length)
  throw new Error(
    `Missing artwork (${missing.length}):\n${missing.join("\n")}`,
  );
fs.writeFileSync(
  path.join(root, "src/data/art.generated.json"),
  JSON.stringify(result, null, 2) + "\n",
);
console.log(
  `Art manifest: ${result.length} assets (${webpDeliveryCount} WebP delivery); missing ${missing.length}.`,
);
