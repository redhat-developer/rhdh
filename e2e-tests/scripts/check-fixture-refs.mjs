import console from "node:console";
import { globSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

import ts from "typescript";
import { isMap, isScalar, isSeq, parseAllDocuments, visit } from "yaml";

const root = fileURLToPath(new URL("../..", import.meta.url));
const branch =
  process.argv[2] ??
  (process.env.GITHUB_BASE_REF || process.env.GITHUB_REF_NAME);
if (!/^(?:main|release-\d+\.\d+)$/u.test(branch ?? "")) {
  console.error(
    "Usage: node e2e-tests/scripts/check-fixture-refs.mjs <main|release-X.Y>",
  );
  process.exit(1);
}

const references = new Map();
const githubPath =
  /^\/([^/]+\/[^/]+)\/(blob|raw|tree)\/(?:refs\/(heads|tags)\/)?([^/]+)(?:\/(.*))?$/u;
const rawPath = /^\/([^/]+\/[^/]+)\/(?:refs\/(heads|tags)\/)?([^/]+)\/(.+)$/u;

function addReference(
  value,
  file,
  { base, directory = false, techdocs = false } = {},
) {
  if (typeof value !== "string" || !value.trim() || value.includes("${{"))
    return;
  if (!URL.canParse(value, base)) return;
  const url = new URL(value, base);
  if (url.protocol !== "https:") return;
  if (references.has(url.href)) return;

  if (url.hostname === "github.com") {
    const match = githubPath.exec(url.pathname);
    if (techdocs && match?.[2] !== "tree") {
      throw new Error(
        `${file}: ${url.href} needs a GitHub tree ref for TechDocs`,
      );
    }
    if (match) {
      const [, repo, kind, refType, ref, path = ""] = match;
      references.set(url.href, {
        file,
        repo,
        refType,
        ref,
        path,
        directory: directory || kind === "tree",
      });
    }
  } else if (url.hostname === "raw.githubusercontent.com") {
    const match = rawPath.exec(url.pathname);
    if (match) {
      const [, repo, refType, ref, path] = match;
      references.set(url.href, { file, repo, refType, ref, path, directory });
    }
  }
}

function scanYaml(source, file, base) {
  for (const document of parseAllDocuments(source)) {
    if (document.errors.length > 0)
      throw new Error(`${file}: ${document.errors[0].message}`);
    visit(document, {
      Map(_key, map) {
        const locations = map.getIn(["catalog", "locations"]);
        if (isSeq(locations)) {
          for (const location of locations.items) {
            if (isMap(location))
              addReference(location.get("target"), file, { base });
          }
        }
        if (map.get("kind") === "Location") {
          addReference(map.getIn(["spec", "target"]), file, { base });
          const targets = map.getIn(["spec", "targets"]);
          if (isSeq(targets)) {
            for (const target of targets.items) {
              if (isScalar(target)) addReference(target.value, file, { base });
            }
          }
        }
        const action = map.get("action");
        if (
          typeof action === "string" &&
          /^fetch:(?:plain|template)(?::file)?$/u.test(action)
        ) {
          addReference(map.getIn(["input", "url"]), file, {
            base,
            directory: !action.endsWith(":file"),
          });
        }
      },
      Pair(_key, { key, value }) {
        if (!isScalar(key) || !isScalar(value)) return;
        if (
          key.value === "backstage.io/techdocs-ref" &&
          typeof value.value === "string" &&
          value.value.startsWith("url:")
        ) {
          addReference(value.value.slice(4), file, { base, techdocs: true });
        } else if (/^\$(?:openapi|json|text|yaml)$/u.test(key.value)) {
          addReference(value.value, file, { base });
        }
      },
    });
  }
}

const files = globSync(
  [
    ".ci/pipelines/{resources,value_files}/**/*.{yaml,yml}",
    "catalog-entities/**/*.{yaml,yml}",
    "e2e-tests/playwright/**/*.{ts,yaml,yml}",
  ],
  { cwd: root },
);

for (const file of files) {
  const path = resolve(root, file);
  if (!statSync(path).isFile()) continue;
  const source = readFileSync(path, "utf8");
  if (file.endsWith(".ts")) {
    const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const readStrings = (node) => {
      if (ts.isStringLiteralLike(node)) addReference(node.text, file);
      ts.forEachChild(node, readStrings);
    };
    readStrings(syntax);
    continue;
  }

  const base = file.startsWith("catalog-entities/")
    ? `https://github.com/redhat-developer/rhdh/blob/${branch}/${file}`
    : undefined;
  scanYaml(source, file, base);
}

if (references.size === 0) throw new Error("No E2E fixture references found");

async function checkReference([
  url,
  { file, repo, refType, ref, path, directory },
]) {
  const source = `${file}: ${url}`;
  if (repo.toLowerCase() === "redhat-developer/rhdh") {
    if (refType === "tags" || ref !== branch)
      return `${source} must use ${branch}`;
    const localPath = decodeURIComponent(path);
    if (
      localPath.split("/").some((part) => part === "..") ||
      localPath.startsWith("/")
    ) {
      return `${source} has an invalid path`;
    }
    const entry = statSync(resolve(root, localPath), { throwIfNoEntry: false });
    if (directory ? !entry?.isDirectory() : !entry?.isFile()) {
      return `${source} is missing in the checkout`;
    }
    return;
  }
  if (refType || !/^[a-f0-9]{40}$/iu.test(ref))
    return `${source} must use a full commit SHA`;

  const treePath = path ? `/${path.replace(/\/$/u, "")}` : "";
  const target = directory
    ? `https://github.com/${repo}/tree/${ref}${treePath}`
    : `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
  const yaml = !directory && /\.ya?ml$/u.test(path);
  try {
    const response = await globalThis.fetch(target, {
      method: yaml ? "GET" : "HEAD",
      redirect: directory ? "manual" : "follow",
      signal: globalThis.AbortSignal.timeout(15_000),
    });
    if (!response.ok) return `${source} returned HTTP ${response.status}`;
    if (yaml) {
      // Follow child locations and static template inputs at the pinned ref.
      scanYaml(
        await response.text(),
        url,
        `https://github.com/${repo}/blob/${ref}/${path}`,
      );
    }
  } catch (error) {
    return `${source}: ${error.message}`;
  }
}

const failures = [];
const checked = new Set();
let pending = [...references];
while (pending.length > 0) {
  for (const [url] of pending) checked.add(url);
  failures.push(
    ...(await Promise.all(pending.map(checkReference))).filter(Boolean),
  );
  pending = [...references].filter(([url]) => !checked.has(url));
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Validated ${references.size} E2E fixture URLs for ${branch}`);
}
