# translations-backend

In-tree RHDH backend plugin that serves merged JSON translation catalogs at
`/api/translations`. It is part of the foundation stack and is registered by
`packages/backend` by default.

## Behavior

- Discovers valid JSON files in the repository-root `translations/` directory
  (including files mounted there in a deployment).
- Applies paths listed in `i18n.overrides` last (highest priority).
- Caches the merged catalog until the backend restarts.

## Local development

The backend package is already added in this repository:

```ts
backend.add(import('@internal/plugin-translations-backend'));
```

Example override config (paths are relative to `packages/backend` for local
workspace development):

```yaml
i18n:
  overrides:
    - ../../translations/custom-overrides.json
```

See [Customizing Red Hat Developer Hub](../../docs/customization.md#adding-or-overriding-translation-strings-in-nfs).
