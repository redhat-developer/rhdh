import fs from 'node:fs';
import path from 'node:path';

// Runtime assets are stored as one compressed archive to keep the executable
// small. Extract them to a private directory under /tmp so the image itself can
// run with a read-only root filesystem. /app contains symlinks to this tree,
// matching the build-time paths embedded in import.meta.url by Bun.
const embeddedRoot = path.resolve(import.meta.dir, '../..');
const archivePath = path.join(embeddedRoot, 'runtime-assets.tar.gz');
const assetRoot =
  process.env.RHDH_RUNTIME_ASSET_ROOT || '/tmp/rhdh-runtime-assets';

if (fs.existsSync(assetRoot)) {
  const stat = fs.lstatSync(assetRoot);
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (uid !== undefined && stat.uid !== uid)
  ) {
    throw new Error(`Unsafe runtime asset directory: ${assetRoot}`);
  }
} else {
  fs.mkdirSync(assetRoot, { recursive: true, mode: 0o700 });
}
fs.chmodSync(assetRoot, 0o700);

if (!(await Bun.file(archivePath).exists())) {
  throw new Error(`Missing embedded runtime assets: ${archivePath}`);
}

await new Bun.Archive(Bun.file(archivePath)).extract(assetRoot);
process.env.RHDH_RUNTIME_ASSET_ROOT = assetRoot;

await import('./virtual-modules');
await import('../../packages/backend/dist/index.cjs.js');
