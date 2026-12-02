/**
 * @type {import('lint-staged').Configuration}
 */
module.exports = {
  "{e2e-tests/**,.ci/pipelines/**,scripts/lifecycle.sh,.lintstagedrc.cjs}":
    () => "yarn --cwd e2e-tests test:unit",
};
