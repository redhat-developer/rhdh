export const TEMPLATES = [
  "Add ArgoCD to an existing project",
  "Ansible Job Template",
  "Create a .NET Frontend application in Azure DevOps with a CI pipeline",
  "Create a Go Backend application with a CI pipeline",
  "Ansible Job",
  "Create a Node.js Backend application with a CI pipeline",
  "Create a Python application in GitLab with a CI pipeline",
  "Create a Quarkus Backend application with a CI pipeline",
  "Register existing component to Software Catalog",
  "Create a Spring Boot Backend application with a CI pipeline",
  "Create a techdocs sample",
  "Create a tekton CI Pipeline",
];

const annotatorTemplate =
  "https://github.com/redhat-developer/rhdh/blob/release-1.10/catalog-entities/e2e-test-resources/annotator-template.yaml";

// Presubmits must import the fixture from the PR, before it exists on the base branch.
const pullSha = process.env.PULL_PULL_SHA ?? "";
export const ANNOTATOR_TEMPLATE = /^[a-f0-9]{40}$/u.test(pullSha)
  ? annotatorTemplate.replace(/\/blob\/[^/]+\//u, `/blob/${pullSha}/`)
  : annotatorTemplate;
