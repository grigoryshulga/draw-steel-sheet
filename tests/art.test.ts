import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import builder from "../src/data/builder.generated.json";
import kits from "../src/data/kits.generated.json";
import {
  ART_ASSETS,
  artFor,
  artForArticle,
  type ArtKind,
} from "../src/lib/art";

function readWebp(
  src: string,
  expectedPrefix: string,
  options: { requireAlpha?: boolean } = {},
) {
  const requireAlpha = options.requireAlpha ?? true;
  expect(src).toMatch(new RegExp(`^${expectedPrefix}[a-z0-9/-]+\\.webp$`));
  const data = readFileSync(path.join(process.cwd(), "public", src));
  expect(data.length).toBeGreaterThanOrEqual(30);
  expect(data.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(data.subarray(8, 12).toString("ascii")).toBe("WEBP");
  const chunk = data.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const hasAlpha = Boolean(data[20] & 0x10);
    // VP8X flags bit 4 (0x10) indicates the alpha channel survives delivery processing.
    if (requireAlpha) expect(hasAlpha, `${src}: VP8X alpha bit`).toBe(true);
    return {
      width: 1 + (data[24] | (data[25] << 8) | (data[26] << 16)),
      height: 1 + (data[27] | (data[28] << 8) | (data[29] << 16)),
    };
  }
  if (chunk === "VP8L") {
    expect(data[20]).toBe(0x2f);
    const bits = data.readUInt32LE(21);
    const hasAlpha = Boolean((bits >> 28) & 1);
    if (requireAlpha) expect(hasAlpha, `${src}: VP8L alpha bit`).toBe(true);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  if (chunk === "VP8 " && !requireAlpha) {
    // Opaque lossy WebP (no redundant alpha channel when source pixels are 100% opaque).
    expect(data[20] & 1, `${src}: VP8 keyframe`).toBe(0);
    expect([data[23], data[24], data[25]], `${src}: VP8 start code`).toEqual([
      0x9d, 0x01, 0x2a,
    ]);
    return {
      width: data.readUInt16LE(26) & 0x3fff,
      height: data.readUInt16LE(28) & 0x3fff,
    };
  }
  throw new Error(
    `Expected ${requireAlpha ? "WebP with alpha (VP8X/VP8L)" : "valid WebP (VP8X/VP8L/VP8 )"}, got ${chunk}: ${src}`,
  );
}

describe("Illustration catalog", () => {
  it("covers every selectable ancestry, class, career and kit without duplicate subjects", () => {
    const catalogs: [ArtKind, { name: string }[]][] = [
      ["class", builder.classes],
      ["ancestry", builder.ancestries],
      ["career", builder.careers],
      ["kit", kits],
    ];
    expect(ART_ASSETS).toHaveLength(
      catalogs.reduce((count, [, items]) => count + items.length, 0),
    );
    for (const [kind, items] of catalogs) {
      for (const item of items)
        expect(artFor(kind, item.name), `${kind}: ${item.name}`).toBeDefined();
    }
    expect(
      new Set(ART_ASSETS.map((art) => `${art.kind}:${art.name}`)).size,
    ).toBe(ART_ASSETS.length);
  });
  it("ships real WebP delivery artwork and lightweight previews with alpha, matching manifest dimensions", () => {
    for (const art of ART_ASSETS) {
      const delivery = readWebp(art.src, "/art/delivery/");
      expect(delivery).toEqual({
        width: art.width,
        height: art.height,
      });
      expect(delivery.width).toBeLessThanOrEqual(1200);
      expect(delivery.height).toBeLessThanOrEqual(1600);
      expect(art.thumbnailSrc).toBeDefined();
      const preview = readWebp(art.thumbnailSrc!, "/art/previews/");
      expect(preview.width).toBeLessThanOrEqual(360);
      expect(preview.height).toBeLessThanOrEqual(480);
    }
  });
  it("ships valid WebP delivery banners for every class hero PNG within 1200x1600", () => {
    const sourceDir = path.join(process.cwd(), "public/art/classes/heroes");
    const pngFiles = readdirSync(sourceDir)
      .filter((file) => file.endsWith(".png"))
      .sort();
    expect(pngFiles.length).toBeGreaterThanOrEqual(10);

    for (const file of pngFiles) {
      const pngBytes = readFileSync(path.join(sourceDir, file));
      expect(pngBytes.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(pngBytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
      const sourceWidth = pngBytes.readUInt32BE(16);
      const sourceHeight = pngBytes.readUInt32BE(20);

      // Class hero banners are full-bleed opaque crops encoded with webp:alpha-quality=90
      // (so libwebp emits VP8 for opaque banners and VP8X/VP8L if any transparency is present).
      const webpSrc = `/art/delivery/classes/heroes/${file.replace(/\.png$/, ".webp")}`;
      const delivery = readWebp(webpSrc, "/art/delivery/classes/heroes/", {
        requireAlpha: false,
      });
      expect(delivery.width).toBeGreaterThan(0);
      expect(delivery.height).toBeGreaterThan(0);
      expect(delivery.width).toBeLessThanOrEqual(1200);
      expect(delivery.height).toBeLessThanOrEqual(1600);
      if (sourceWidth <= 1200 && sourceHeight <= 1600) {
        expect(delivery).toEqual({ width: sourceWidth, height: sourceHeight });
      }
      const webpBytes = readFileSync(path.join(process.cwd(), "public", webpSrc));
      expect(webpBytes.length).toBeLessThan(pngBytes.length);
    }
  });
  it("links each illustration to its rule article and preserves attribution", () => {
    for (const art of ART_ASSETS) {
      expect(art.articleIds.length).toBeGreaterThan(0);
      for (const id of art.articleIds) expect(artForArticle(id)).toBe(art);
      expect(art.credit).not.toBe("");
      if (art.origin === "official")
        expect(art.sourceUrl).toMatch(/^https:\/\//);
    }
    expect(artForArticle("0841")).toBe(artFor("class", "Тактик"));
    expect(artFor("class", " ТАКТИК ")).toBe(artFor("class", "Тактик"));
    expect(artFor("kit", "Нет такого комплекта")).toBeUndefined();
    expect(artForArticle("not-an-article")).toBeUndefined();
  });
});
