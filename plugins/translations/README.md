# translations

In-tree RHDH frontend plugin that provides the NFS `translationsApiModule` and
related translation APIs (JSON catalog loading from the translations backend,
pseudo-localization, and a debug Translations page).

This package is part of the RHDH foundation stack. The NFS app registers
`translationsApiModule` by default; no customer app-config import is required
for the API itself.

## NFS JSON translations

`translationsApiModule` replaces the built-in `TranslationApi` so the app can
merge JSON catalogs from `/api/translations` over `TranslationBlueprint`
resources. Pair it with `@internal/plugin-translations-backend`.

```ts
import translationsApiModule from '@internal/plugin-translations/translations-api-module';

const app = createApp({ features: [translationsApiModule] });
```

JSON files under the repository-root `translations/` directory (or a mount at
`/opt/app-root/src/translations/`) are discovered by the backend. Paths in
`i18n.overrides` take highest priority. See
[Customizing Red Hat Developer Hub](../../docs/customization.md#adding-or-overriding-translation-strings-in-nfs).

## Testing the translations UI

### Prerequisites

1. Start RHDH with NFS from the repo root (`yarn dev` or `yarn start` plus the
   app). The app registers this plugin and `translationsApiModule` by default.
2. Ensure `api:app/app-language` lists at least two locales so the Settings
   language toggle appears (see `app-config.yaml`):

```yaml
app:
  extensions:
    - api:app/app-language:
        config:
          availableLanguages: [en, de, es, fr, it, ja]
          defaultLanguage: en
```

### Debug page

Open `/translations` in the running app. The page shows:

- language toggle
- export of default (English) translation keys
- a table of loaded translation resources / keys for the active language

You can also run this plugin alone for UI work:

```bash
cd plugins/translations
yarn start
```

### Language switching

1. Open **Settings** → language control (or use the toggle on `/translations`).
2. Switch between locales (for example English → French).
3. Confirm UI strings from `TranslationBlueprint` resources and JSON catalogs
   update for the selected language.

### JSON catalog overrides

Use this to verify that `/api/translations` merges override files over
discovered catalogs and blueprint defaults.

1. Create a JSON file (for example `plugins/translations/dev/local-overrides.json`):

```json
{
  "plugin.translations": {
    "en": {
      "page.title": "[OVERRIDE] Translations",
      "page.subtitle": "[OVERRIDE] JSON catalog override is working"
    },
    "fr": {
      "page.title": "[OVERRIDE] Traductions",
      "page.subtitle": "[OVERRIDE] Le catalogue JSON fonctionne"
    }
  },
  "user-settings": {
    "en": {
      "languageToggle.title": "[OVERRIDE] Language"
    }
  }
}
```

2. Point `i18n.overrides` at it in `app-config.local.yaml` (paths are relative
   to `packages/backend`):

```yaml
i18n:
  overrides:
    - ../../plugins/translations/dev/local-overrides.json
```

3. Restart the backend (catalogs load at startup), then check:

```bash
curl -s http://localhost:7007/api/translations | jq '."plugin.translations".en'
```

4. Reload the UI and open `/translations` — titles should show the `[OVERRIDE]`
   prefix. Switch to French to confirm locale-specific overrides.

Files listed in `i18n.overrides` win over auto-discovered files under
`translations/`. Edit the JSON and restart the backend to pick up changes.

### Pseudo-localization

Stretch/wrap translated strings to spot layout issues:

- Query param: `http://localhost:3000/?pseudolocalization=true`
  (optional `lng=en` to pin the language to stretch)
- Or in app-config:

```yaml
i18n:
  pseudolocalization:
    enabled: true
    # optional — defaults to the active UI language
    language: en
```

Reload the app after enabling. Strings that go through the translation API
appear wrapped/stretched via `i18next-pseudo`.
