import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants } from 'node:zlib';

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
const COMPRESSIBLE = /\.(?:js|css|json|html|svg)$/;

async function collectCompressibleFiles(directory, out = []) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectCompressibleFiles(file, out);
    } else if (COMPRESSIBLE.test(entry.name)) {
      out.push(file);
    }
  }
  return out;
}

// Precompress only build output; requests never spend CPU compressing rule packs.
export async function compressAssets(directory) {
  const files = await collectCompressibleFiles(directory);
  const concurrency = Math.min(os.availableParallelism?.() ?? 4, 8);
  let nextIndex = 0;

  const workerCount = Math.min(concurrency, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const file = files[nextIndex++];
        const data = await fs.readFile(file);
        if (data.length < 1024) continue;
        const [brData, gzData] = await Promise.all([
          brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
          gz(data, { level: 9 }),
        ]);
        await Promise.all([
          fs.writeFile(`${file}.br`, brData),
          fs.writeFile(`${file}.gz`, gzData),
        ]);
      }
    }),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  await compressAssets(path.resolve('dist'));
}
