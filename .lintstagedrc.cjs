/**
 * @type {import('lint-staged').Configuration}
 */
module.exports = {
  "{e2e-tests/**,.ci/pipelines/**,.lintstagedrc.cjs}": () =>
    "yarn --cwd e2e-tests test:unit",
  // scripts/lifecycle.ts has no package of its own; it borrows e2e-tests' oxfmt.
  "scripts/lifecycle*.ts": (files) => [
    `e2e-tests/node_modules/.bin/oxfmt --check -c e2e-tests/.oxfmtrc.json ${files.join(" ")}`,
    "node --test scripts/lifecycle.test.ts",
  ],
};
