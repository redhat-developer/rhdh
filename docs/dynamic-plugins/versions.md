
## RHDH next (pre-release, versions can change for final release)

<!-- source
https://github.com/redhat-developer/rhdh/blob/main/backstage.json
-->

Based on [Backstage 1.58.0](https://backstage.io/docs/releases/v1.58.0)

To bootstrap Backstage app that is compatible with RHDH next, you can use:

```bash
npx @backstage/create-app@0.9.5
```

### Frontend packages


| **Package**                    | **Version** |
| ------------------------------ | ----------- |
| `@backstage/catalog-model` | `1.10.4` |
| `@backstage/config` | `1.3.12` |
| `@backstage/core-app-api` | `1.20.9` |
| `@backstage/core-components` | `0.18.17` |
| `@backstage/core-plugin-api` | `1.13.1` |
| `@backstage/integration-react` | `1.3.1` |



If you want to check versions of other packages, you can check the 
[`package.json`](https://github.com/redhat-developer/rhdh/blob/main/packages/app/package.json) in the
[`app`](https://github.com/redhat-developer/rhdh/tree/main/packages/app) package 
in the `main` branch of the [RHDH repository](https://github.com/redhat-developer/rhdh/tree/main).

### Backend packages


| **Package**                    | **Version** |
| ------------------------------ | ----------- |
| `@backstage/backend-app-api` | `1.9.1` |
| `@backstage/backend-defaults` | `0.20.0` |
| `@backstage/backend-dynamic-feature-service` | `0.9.0` |
| `@backstage/backend-plugin-api` | `1.12.1` |
| `@backstage/catalog-model` | `1.10.4` |
| `@backstage/cli-node` | `0.4.0` |
| `@backstage/config` | `1.3.12` |
| `@backstage/config-loader` | `undefined` |



If you want to check versions of other packages, you can check the
[`package.json`](https://github.com/redhat-developer/rhdh/blob/main/packages/backend/package.json) in the
[`backend`](https://github.com/redhat-developer/rhdh/tree/main/packages/backend) package
in the `main` branch of the [RHDH repository](https://github.com/redhat-developer/rhdh/tree/main).
