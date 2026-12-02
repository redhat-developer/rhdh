# Ship translations APIs in the RHDH foundation stack

## Status

Accepted

## Context

RHDH localization for the New Frontend System (NFS) depends on:

- a frontend `translationsApiModule` that replaces the built-in `TranslationApi`
  so JSON catalogs from `/api/translations` can merge over
  `TranslationBlueprint` resources; and
- a translations backend that discovers and serves those catalogs.

Those packages previously lived in the independent
`rhdh-plugins/workspaces/translations` workspace and were consumed as published
npm packages. That made core i18n infrastructure look like an optional dynamic
plugin concern, even though every NFS deployment needs it.

## Decision

Keep the translations frontend API plugin and translations backend as in-tree
packages under `plugins/` in the RHDH repository:

- `@internal/plugin-translations`
- `@internal/plugin-translations-backend`

Wire them into `packages/app` and `packages/backend` by default. Customers do
not need additional imports or app-config to get foundation i18n behavior.
Customer JSON overrides continue to use `i18n.overrides` and files under
`translations/` as documented in `docs/customization.md`.

The independent Translations workspace is removed from `rhdh-plugins`.

## Consequences

- i18n infrastructure versions with the RHDH foundation image instead of a
  separately published plugin.
- Plugin authors still contribute locale messages via `TranslationBlueprint`
  modules; they do not depend on the former published translations packages.
- The `/translations` debug surface is available from the in-tree frontend
  plugin without optional dynamic-plugin install.
