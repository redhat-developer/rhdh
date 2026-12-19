// AOT builds resolve dynamic require() calls against the real filesystem.
// RHDH resolves package.json files dynamically, so point those lookups at the
// embedded asset tree before the backend starts.
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';

// The embedded entry extracts runtime assets to a temporary directory and
// points RHDH_RUNTIME_ASSET_ROOT at it. Source runs fall back to the repo root.
const virtualRoot = process.env.RHDH_RUNTIME_ASSET_ROOT
  ? path.resolve(process.env.RHDH_RUNTIME_ASSET_ROOT)
  : path.resolve(import.meta.dir, '../..');
const moduleWithResolver = Module as unknown as {
  _resolveFilename: (
    request: string,
    parent: unknown,
    isMain: boolean,
    options: unknown,
  ) => string;
};
const originalResolveFilename = moduleWithResolver._resolveFilename;

moduleWithResolver._resolveFilename = function (
  request,
  parent,
  isMain,
  options,
) {
  try {
    return originalResolveFilename.call(this, request, parent, isMain, options);
  } catch (error) {
    const candidates = [
      path.join(virtualRoot, 'node_modules', request),
      path.join(virtualRoot, request),
    ];

    if (request.endsWith('/package.json')) {
      const packageName = request.slice(0, -'/package.json'.length);
      if (packageName === 'app' || packageName === 'backend') {
        candidates.push(
          path.join(virtualRoot, 'packages', packageName, 'package.json'),
        );
      } else if (packageName.startsWith('@internal/plugin-')) {
        candidates.push(
          path.join(
            virtualRoot,
            'plugins',
            packageName.slice('@internal/plugin-'.length),
            'package.json',
          ),
        );
      }
    }
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    throw error;
  }
};
