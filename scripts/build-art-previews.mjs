import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const CATEGORIES = ["classes", "ancestries", "kits", "careers"];
const DELIVERY_ONLY_DIRECTORIES = ["classes/heroes"];
const CONCURRENCY = 8;
const force = process.argv.includes("--force");

const deliveryArgs = (source) => [
  source,
  "-resize",
  "1200x1600>",
  "-strip",
  "-quality",
  "82",
  "-define",
  "webp:method=5",
  "-define",
  "webp:alpha-quality=90",
];

const tasks = [];
let removedLegacyPngs = 0;

for (const category of CATEGORIES) {
  const previewDir = path.join("public/art/previews", category);
  if (fs.existsSync(previewDir)) {
    for (const file of fs.readdirSync(previewDir)) {
      if (file.endsWith(".png")) {
        fs.unlinkSync(path.join(previewDir, file));
        removedLegacyPngs += 1;
      }
    }
  }

  const directory = path.join("public/art", category);
  if (!fs.existsSync(directory)) continue;

  for (const file of fs.readdirSync(directory)) {
    if (!file.endsWith(".png")) continue;
    const source = path.join(directory, file);
    const webpName = file.replace(/\.png$/, ".webp");

    // Delivery thumbnails and full-size WebP variants; original PNG sources stay untouched.
    tasks.push({
      kind: "preview",
      source,
      output: path.join("public/art/previews", category, webpName),
      args: [
        source,
        "-resize",
        "360x480>",
        "-strip",
        "-quality",
        "80",
        "-define",
        "webp:method=5",
        "-define",
        "webp:alpha-quality=85",
      ],
    });
    tasks.push({
      kind: "delivery",
      source,
      output: path.join("public/art/delivery", category, webpName),
      args: deliveryArgs(source),
    });
  }
}

for (const subdir of DELIVERY_ONLY_DIRECTORIES) {
  const directory = path.join("public/art", subdir);
  if (!fs.existsSync(directory)) continue;

  for (const file of fs.readdirSync(directory)) {
    if (!file.endsWith(".png")) continue;
    const source = path.join(directory, file);
    const webpName = file.replace(/\.png$/, ".webp");

    // Full-size WebP delivery banners; original PNG sources stay untouched.
    tasks.push({
      kind: "delivery",
      source,
      output: path.join("public/art/delivery", subdir, webpName),
      args: deliveryArgs(source),
    });
  }
}

let previewBytes = 0;
let deliveryBytes = 0;
let previewCount = 0;
let deliveryCount = 0;
let nextIndex = 0;

const workerCount = Math.min(CONCURRENCY, tasks.length);
await Promise.all(
  Array.from({ length: workerCount }, async () => {
    while (nextIndex < tasks.length) {
      const task = tasks[nextIndex++];
      fs.mkdirSync(path.dirname(task.output), { recursive: true });
      if (
        force ||
        !fs.existsSync(task.output) ||
        fs.statSync(task.output).mtimeMs < fs.statSync(task.source).mtimeMs
      ) {
        await run("magick", [...task.args, task.output]);
      }
      const size = fs.statSync(task.output).size;
      if (task.kind === "preview") {
        previewBytes += size;
        previewCount += 1;
      } else {
        deliveryBytes += size;
        deliveryCount += 1;
      }
    }
  }),
);

console.log(
  `${previewCount} WebP previews (${(previewBytes / 1024 / 1024).toFixed(2)} MiB), ` +
    `${deliveryCount} WebP delivery assets (${(deliveryBytes / 1024 / 1024).toFixed(2)} MiB)` +
    (removedLegacyPngs ? `, removed ${removedLegacyPngs} legacy PNG previews.` : "."),
);
