# Customizing the look of your showcase instance

To customize the look of your showcase instance, you can edit the `app-config.yaml` file in the root of this repository. The customizations used to configure the app are loaded by the backstage app at startup, with certain values being queried by the app at runtime.

> **NFS default:** RHDH ships the Backstage new frontend system (`packages/app`). For NFS-specific configuration, see [Migrating RHDH Frontend Configuration to the Backstage New Frontend System](dynamic-plugins/migrating-config-to-new-frontend-system.md). Sections below marked **legacy OFS only** do not apply to the default NFS app shell.

## Changing the Sidebar Logo

The NFS sidebar is provided by the `app-defaults` dynamic plugin. It reads the logo settings below and falls back to the RHDH logos from `@red-hat-developer-hub/backstage-plugin-theme`. When the global-header plugin is enabled, branding stays in the sidebar; the header company-logo slot is hidden by app shell CSS so it does not duplicate the sidebar logo.

The sidebar uses two logos - one for the expanded sidebar and one for the collapsed sidebar.

- To customize the logo for the expanded sidebar, provide a both light and dark mode Base64 encoded images of your logo in the `app.branding.fullLogo` field of the `app-config.yaml`. You may also opt to provide a single Base64 encoded image that will be used for both light and dark modes.
- To change the width of logo, provide your required size of logo in the `app.branding.fullLogoWidth` field of `app-config.yaml`
- Similarly, to customize the logo for the collapsed sidebar, provide either a string value of a Base64 encoded image, or both light and dark mode Base64 encoded images of your logo in the `app.branding.iconLogo` field of the `app-config.yaml`.

```yaml title="app-config.yaml"
app:
  branding:
    fullLogo:
      light: ${BASE64_EMBEDDED_FULL_LOGO_LIGHT} # SVG Example: data:image/svg+xml;base64,PD94...
      dark: ${BASE64_EMBEDDED_FULL_LOGO} # SVG Example: data:image/svg+xml;base64,PD94...
    fullLogoWidth: ${FULL_LOGO_WIDTH} # The following units are supported: <number>, px, em, rem, <percentage>
    iconLogo: ${BASE64_EMBEDDED_ICON_LOGO} # PNG Example: data:image/png;base64,iVBO...
```

![Default Icon Logo when side bar is collapsed](images/default-collapsed-icon.png)
![Default Full Logo when side bar is expanded](images/default-expanded-logo.png)

## Hiding Sidebar Elements

The NFS `app-defaults` dynamic plugin supplies the sidebar elements. Disable individual elements through `app.extensions`:

```yaml title="app-config.yaml"
app:
  extensions:
    - sidebar-element:app/logo: false
    - sidebar-element:app/search: false
    - sidebar-item-group:app/settings: false
    - sidebar-item-group:app/admin: false
```

The legacy OFS app shell also supports the `app.sidebar.search`, `app.sidebar.settings`, and `app.sidebar.administration` flags.

## Customizing the Sidebar Menu Items

The NFS `app-defaults` dynamic plugin reads sidebar entries from `app.sidebar.items` and `app.sidebar.groups`. Items can link to pages or external sites and can be nested under groups:

```yaml title="app-config.yaml"
app:
  sidebar:
    items:
      - title: Runbooks
        icon: docs
        to: https://docs.example.com/runbooks
        priority: 10
      - title: Grafana
        to: /grafana
        group: tools
    groups:
      - id: tools
        title: Tools
        icon: extension
        priority: 20
```

For entries contributed by a dynamic plugin, use `app.sidebar.plugins.<pluginName>` so multiple plugins can add items without replacing each other's arrays. The `app-defaults` plugin README documents all supported item and group fields.

## Customizing Learning Paths (NFS)

The `app-defaults` dynamic plugin provides the `/learning-paths` page and its sidebar entry. The default catalog index enables app-defaults; custom plugin configurations must enable app-defaults 1.4.0 or newer. No separate `app.extensions` entry is needed for the page or its translations.

App-defaults supplies Learning Paths page and error messages in German, Spanish, French, Italian, and Japanese. App-defaults 1.8.0 and newer also localizes the NFS sidebar title; 1.10.0 and newer localizes the page header title. The old `app.learningPaths.*` messages in the RHDH app are not used by this dynamic page.

The plugin requests card data from the backend proxy at `/developer-hub/learning-paths` by default. Configure that proxy endpoint to serve your own JSON, or set `developerHub.proxyPath` if the proxy is mounted elsewhere. When the request fails, app-defaults displays the example data bundled with the plugin.

See [Customizing Learning Paths in app-defaults](https://github.com/redhat-developer/rhdh-plugins/blob/main/workspaces/app-defaults/plugins/app-defaults/README.md#customizing-learning-paths) for proxy configuration examples and the JSON source format.

### Legacy OFS menu configuration

The legacy OFS app shell uses `dynamicPlugins.frontend.default.main-menu-items.menuItems` to control order and nested items. The NFS sidebar does not read this setting. Prefix OFS main menu item keys with `default.`.

```yaml title="app-config.yaml"
dynamicPlugins:
  frontend:
    default.main-menu-items: # key for configuring static main menu items
      default.<menu_group_parent_item_name>: # must be configured if it is specified as the parent of any menu items. `default.` prefix is required for a main menu item key
        icon: my_menu_group_icon # required for parent menu items, defines the icon for the menu group
        title: my_menu_group_title # required for parent menu items, defines the icon for the menu group
        priority: 100 # optional, specifies the order of the parent menu item in the sidebar
      default.<menu_item_name>: # key of the menu item configuration. `default.` prefix is required for a main menu item key
        parent: my_menu_group # optional, specifies the parent menu item for this item
        priority: 10 # optional, specifies the order of this menu item within its menu level
        icon: my_menu_group_icon # optional, defines the icon for the menu group
        title: my_menu_group_title # required for new menu items, for default menu items if not provided will pick the default title and if provided as empty string '', then this will be hidden
        to: </path/to/the/target/page> # optional, specifies the target navigation path
```

`default.<menu_item_name>`: The `default.` prefix is mandatory to ensure that the menu item is recognized as a main menu item. It should be used for both individual menu items and parent menu group configurations.

See [Menu items](dynamic-plugins/frontend-plugin-wiring.md#menu-items) from dynamic-plugins documentation for more details.

## Changing the favicon and tab title

> **Favicon from `iconLogo` (legacy OFS only):** The legacy OFS app shell could update the favicon from `app.branding.iconLogo` at runtime. The NFS app uses static favicon assets in `packages/app/public/` and does not apply `iconLogo` to the tab icon.

To customize the tab title, provide a string value to the `app.title` field in the `app-config.yaml`:

```yaml title="app-config.yaml"
app:
  title: my-custom-title
```

You should then see the title of the tab in the form of `<page title> | my-custom-title`

![Custom Title and Favicon](images/custom-title-and-favicon.png)

## Customizing the your showcase colors

For all the color related customizations, the supported color formats are:

- Hexadecimal (`#nnn` or `#nnnnnn`)
- [hsl()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/hsl) and [hsla()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/hsl#legacy_syntax_hsla)
- [rgb()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/rgb) and [rgba()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/rgb#**legacy_syntax_rgba)
- [color()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/color)

Currently, color customization between light mode and dark mode are separate and can be configured in their corresponding `app.branding.theme.[light or dark]` fields in the `app-config.yaml` file.

### Customizing the primary colors

To customize the color of links and buttons, provide your color in a [supported format](#customizing-the-your-showcase-colors) to the `app.branding.theme.[light or dark].primaryColor` field of the `app-config.yaml` file:

```yaml title="app-config.yaml"
app:
  branding:
    theme:
      light:
        primaryColor: "#38be8b"
      dark:
        primaryColor: "#ab75cf"
```

![Example Light Mode Primary Color](images/example-light-mode-primary-color.png)
![Example Dark Mode Primary Color](images/example-dark-mode-primary-color.png)

### Customizing the header banner colors

The header banner is a comprised of a pattern of two colors. It is possible to provide different customizations depending on whether the app is in light mode or dark mode. To customize the header banner colors, provide your colors in a [supported format](#customizing-the-your-showcase-colors) to the `app.branding.theme.[light or dark].headerColor[1 or 2]` fields of the `app-config.yaml` file.

Example configurations:

```yaml title="app-config.yaml"
app:
  branding:
    theme:
      light:
        headerColor1: "hsl(204 100% 71%)"
        headerColor2: "color(a98-rgb 1 0 0)"
      dark:
        headerColor1: "#0000d0"
        headerColor2: "rgb(255 246 140)"
```

![Example Light Mode Banner](images/example-light-mode-banner.png)
![Example Dark Mode Banner](images/example-dark-mode-banner.png)

### Customizing navigation indicator color

To customize the navigation indicator color of the sidebar for both light mode or dark mode. Provide the color in a [supported format](#customizing-the-your-showcase-colors) in the `app.branding.theme.[light or dark].navigationIndicatorColor` field of the `app-config.yaml` file:

```yaml title="app-config.yaml"
app:
  branding:
    theme:
      light:
        navigationIndicatorColor: "#be0000"
      dark:
        navigationIndicatorColor: "#f4eea9"
```

![Example Light Mode Sidebar Indicator](images/example-sidebar-indicator-light.png)
![Example Dark Mode Sidebar Indicator](images/example-sidebar-indicator-dark.png)

### Customizing sidebar selected item background color

To customize the background color of the selected item in the sidebar for both light mode and dark mode, provide the color in a [supported format](#customizing-the-your-showcase-colors) in the `app.branding.theme.[light or dark].palette.rhdh.general.sidebarItemSelectedBackgroundColor` field of the `app-config.yaml` file:

```yaml title="app-config.yaml"
app:
  branding:
    theme:
      light:
        palette:
          rhdh:
            general:
              sidebarItemSelectedBackgroundColor: "#f0f0f0"
      dark:
        palette:
          rhdh:
            general:
              sidebarItemSelectedBackgroundColor: "#333333"
```

This configuration allows you to ensure proper contrast between the selected item background, the sidebar background color, and the text color. If not specified, the system will use the default theme styling.

**Note**: This color should be chosen to provide adequate contrast with the `navigationIndicatorColor` (which shows the active indicator line) for optimal accessibility.

## Customizing Support button content

To customize the Support button content, provide your support team links and icons to the `app.support` field of the `app-config.yaml` file.

Example configurations:

```
app:
  support:
    url: https://github.com/redhat-developer/rhdh/issues # Used as contact support link on common ErrorPage
    items:                                                      # Used by common SupportButton component
      - title: Issues
        icon: github
        links:
          - url: https://github.com/redhat-developer/rhdh/issues
            title: GitHub Issues
      - title: Join the community
        icon: chat
        links:
          - url: https://github.com/redhat-developer/rhdh
            title: RHDH Community
```

![Example Support Configured](images/example-support-button.png)

If support is not configured, it would look as below.

![Example Support Not Configured](images/support-not-configured.png)

## Customizing Build info content in the user settings page

To customize the build info content in the user settings page, provide your content to the `buildInfo` field in the `app-config.yaml` file.

Example configurations:

```
buildInfo:
  title: <Specify the title you want to display in the build info card.>
  card:
    TechDocs builder: 'local'
    Authentication provider: 'Github'
    RBAC: disabled
  overrideBuildInfo: true # If set to true, only the information specified in this configuration will be displayed. If set to false, the provided details will be shown along with the build versions. By default it will only display the configured information.
```

## Customizing the Language dropdown

The NFS app (`packages/app`) uses Backstage's `AppLanguageApi` extension to configure available languages and the Settings language toggle. It does not use `i18n.locales` or `i18n.defaultLocale` for language selection.

Configure supported locales in `app-config.yaml`:

```yaml title="app-config.yaml"
app:
  extensions:
    - api:app/app-language:
        config:
          availableLanguages: [en, de, es, fr, it, ja]
          defaultLanguage: en
```

- List at least two languages or `UserSettingsLanguageToggle` hides itself (`languages.length <= 1`).
- Include every locale you want users to select. RHDH ships translation resources for `en`, `de`, `es`, `fr`, `it`, and `ja`; JSON catalogs can add other locales, which must also be listed in `availableLanguages`.
- `i18n.locales` and `i18n.defaultLocale` are **legacy OFS only**. `i18n.overrides` is supported for NFS JSON message overrides. The translations frontend API module and translations backend ship in the RHDH foundation stack (`plugins/translations`, `plugins/translations-backend`) and are enabled by default — no optional dynamic-plugin install or customer import is required.

### Adding or overriding translation strings in NFS

The NFS app supports JSON translation catalogs through the in-tree `translationsApiModule` and translations backend. The frontend module fetches the merged catalog from `/api/translations` and applies matching messages over NFS translation resources. The backend discovers JSON files in the repository-root `translations/` directory (also present in the container image at `/opt/app-root/src/translations/`). Use `i18n.overrides` to add explicit override files or give them priority over discovered catalogs, as described below. Do not mount a ConfigMap over `/opt/app-root/src/translations/` — that replaces the built-in catalogs. Mount custom files elsewhere (for example `/opt/app-root/src/custom-translations/`) and list them under `i18n.overrides`. JSON catalogs supplement `TranslationBlueprint` resources; see [Migrating Plugins to the New Frontend System](dynamic-plugins/migrating-plugins-to-new-frontend-system.md) and the [Backstage i18n frontend-system documentation](https://backstage.io/docs/frontend-system/building-plugins/internationalization/).

## Language and translation overrides

> `i18n.locales` and `i18n.defaultLocale` configure language selection only for the legacy OFS app shell. NFS uses `api:app/app-language` as shown above. The in-tree translations backend reads `i18n.overrides` for JSON catalogs in NFS.

To customize the language dropdown on the legacy OFS app, configure the list of locales in the `app-config.yaml` file.

Example configuration:

```
i18n:
  locales: # Legacy OFS only: supported locales. Must include `en`.
    - en
    - de
    - it
  defaultLocale: en # Legacy OFS only: fallback when no browser language matches.
  overrides: # JSON files applied after discovered catalogs; later files win.
    - <path-to>/<overrides-1>.json
    - <path-to>/<overrides-2>.json

```

Example of JSON translation file, where the top-level key is the plugin translation reference ID (defined as translationRef in the [plugin source](https://github.com/backstage/community-plugins/blob/main/workspaces/npm/plugins/npm/src/translations/ref.ts#L23)
)

```
{
  "plugin.npm.translation-ref": {
    "en": {
      "infoCard.title": "NPM Packet JSON {{packageName}}"
    },
    "de": {
      "infoCard.title": "NPM Paket JSON {{packageName}}"
    },
    "zh": {
      "infoCard.title": "NPM 包 JSON {{packageName}}"
    }
  },
  "extensions": {
    "en": {
        "catalogPage.installationAlert": "Backend restart required JSON"
    }
  }
}
```

### Translation file priority order

The translations backend merges JSON catalogs in this order, with later files overriding matching keys:

1. Discovered `backstage-*.json` catalogs.
2. Discovered `community-plugins-*.json` catalogs.
3. Discovered `rhdh-plugins-*.json` catalogs.
4. Discovered `rhdh-*.json` catalogs.
5. Discovered catalogs with other basenames, such as customer files.
6. Files listed in `i18n.overrides`, in the order configured (the last file wins).

Files within each discovered group are sorted by name. After the backend merges JSON catalogs, the NFS `TranslationApi` applies matching JSON messages over registered translation resources while preserving messages that the JSON files do not define.

### Customizing translations

In a translation override JSON file, you can:

1. **Modify Existing Translations**: Edit any English value in the JSON file to override the default translation
2. **Add Other Languages**: Add new language sections (e.g., `"de"`, `"fr"`, `"es"`) to support additional locales by translating the English keys
3. **Add Custom Keys**: Add new translation keys for custom components or plugins

### Example translation override file

You can add other languages as needed:

```json
{
  "rhdh": {
    "en": {
      "app.userSettings.infoCard.title": "Custom RHDH Metadata",
      "menuItem.home": "Dashboard"
    },
    "de": {
      "app.userSettings.infoCard.title": "Benutzerdefinierte RHDH-Metadaten",
      "menuItem.home": "Dashboard"
    },
    "fr": {
      "app.userSettings.infoCard.title": "Métadonnées RHDH personnalisées",
      "menuItem.home": "Tableau de bord"
    }
  }
}
```

### Applying translation overrides

To apply your custom translations:

#### For Local Development

1. **Save the JSON file** in the repository-root `translations/` directory (e.g., `translations/custom-overrides.json`). Files there are discovered automatically.
2. **Update app-config.yaml** to include your override file:

```yaml
i18n:
  overrides:
    - ../../translations/custom-overrides.json # Relative to packages/backend in local workspace development
```

3. **Restart the backend** so it reloads the catalog, then reload the frontend.

#### For OpenShift Environment

1. **Create a ConfigMap** with your translation overrides:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: translation-overrides
  namespace: your-namespace
data:
  custom-overrides.json: |
    {
      "rhdh": {
        "en": {
          "app.userSettings.infoCard.title": "Custom RHDH Metadata"
        },
        "de": {
          "app.userSettings.infoCard.title": "Benutzerdefinierte RHDH-Metadaten"
        }
      }
    }
```

2. **Mount the ConfigMap** in your Backstage custom resource under `spec.application`. Use a path outside `/opt/app-root/src/translations` so the image's built-in catalogs remain available. Mounting over `/opt/app-root/src/translations` replaces that directory and hides the default JSON files:

```yaml
extraFiles:
  configMaps:
    - name: translation-overrides
  mountPath: /opt/app-root/src/custom-translations
```

3. **Update your app-config.yaml** to reference the mounted file. The ConfigMap key must match the filename in the path (here `custom-overrides.json`):

```yaml
i18n:
  overrides:
    - /opt/app-root/src/custom-translations/custom-overrides.json
```

4. **Apply the ConfigMap and deployment** for changes to take effect

### Default Language Selection Priority (legacy OFS only)

Default language selection follows this priority order:

1. **Browser Language Priority**: The system first checks the user's browser language preferences to provide a personalized experience.

2. **Configuration Priority**: If no browser language matches the supported locales, the `defaultLocale` from the `i18n` configuration is used as a fallback.

3. **Fallback Priority**: If neither browser preferences nor configuration provide a match, defaults to `en`.

## Language Preferences

Red Hat Developer Hub automatically saves and restores user language settings across browser sessions. This feature is enabled by default and uses database storage.

### Configuration (Optional)

Language preferences use database storage by default. To opt-out and use browser storage instead, add the following to your `app-config.yaml`:

```yaml title="app-config.yaml"
userSettings:
  persistence: browser # opt-out of database storage
```

### Persistence Options

- **`database`** (default): Stores language preferences in the backend database. Persists across devices and browsers. No configuration required.
- **`browser`** (opt-out): Stores language preferences in browser local storage. Limited to single browser/device.

## How It Works

When users change the language in the UI:

- The preference is automatically saved to storage
- On next login/refresh, the language setting is restored
- Guest users cannot persist language preferences

## Usage

1. Change language using any language selector in the UI
2. Language setting will automatically be saved and restored

## Homepage cards (NFS)

The default NFS app (`packages/app`) only places homepage cards that plugins register as `home-page-widget:*` extensions. You cannot attach an arbitrary OFS `importName` (for example `Headline`, `Placeholder`, `Markdown`, `MarkdownCard`, or `WorldClock`) through `dynamicPlugins.frontend.*.mountPoints`.

Enable the home route, visit tracking, and layout under `app.extensions`. `widgetLayout` keys match each widget's extension id (for example `top-visited-card`) or its `params.name`; the extension id is tried first and is preferred because display names can change between plugin releases. Full mapping, disable examples, and OFS → NFS equivalents are in [Migrating RHDH Frontend Configuration to the Backstage New Frontend System](dynamic-plugins/migrating-config-to-new-frontend-system.md#homepage-cards).

| OFS `importName`                                                     | NFS extension                                   | Status                                                    |
| -------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------- |
| `OnboardingSection`                                                  | `home-page-widget:home/rhdh-onboarding-section` | Equivalent                                                |
| `EntitySection`                                                      | `home-page-widget:home/rhdh-entity-section`     | Equivalent                                                |
| `TemplateSection`                                                    | `home-page-widget:home/rhdh-template-section`   | Equivalent                                                |
| `QuickAccessCard`                                                    | `home-page-widget:home/quick-access-card`       | Equivalent                                                |
| `SearchBar`                                                          | `home-page-widget:home/search-bar`              | Equivalent                                                |
| `FeaturedDocsCard`                                                   | `home-page-widget:home/featured-docs-card`      | Equivalent                                                |
| `CatalogStarredEntitiesCard`                                         | `home-page-widget:home/starred-entities`        | Equivalent                                                |
| `RecentlyVisitedCard`                                                | `home-page-widget:home/recently-visited`        | Equivalent                                                |
| `TopVisitedCard`                                                     | `home-page-widget:home/top-visited`             | Equivalent                                                |
| `Headline`, `Placeholder`, `Markdown` / `MarkdownCard`, `WorldClock` | —                                               | **No NFS widget**                                         |
| `JokeCard`                                                           | `home-page-widget:home/random-joke`             | Upstream widget; **disabled** by the RHDH homepage plugin |

Third-party homepage cards appear only if that plugin ships a `home-page-widget:*` extension.

## Customizing QuickAccess card icons on the Homepage

1. Add the JSON Data source

The QuickAccess card (`home-page-widget:home/quick-access-card`) on the Homepage supports loading data from a JSON file. This JSON file in your GitHub repository or any accessible endpoint can be hosted.

2. Configure the Proxy in `app-config.yaml`

To allow Homepage to fetch data from the hosted JSON file, add the following proxy configuration to your `app-config.yaml`:

```
proxy:
    endpoints:
        # customize your backstage instance
        '/developer-hub':
        target: https://raw.githubusercontent.com/ # i.e https://raw.githubusercontent.com/
        pathRewrite:
            '^/api/proxy/developer-hub$': <path-to-your>.json # e.g. a hosted JSON file for Quick Access card data
        changeOrigin: true
        secure: true
```

3. Supported Icon types

| Icon Type                 | Example                          | Rendered As                                                                                                                                       |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Backstage System Icon** | `"catalog"`                      | Uses Backstage system [icons](https://github.com/backstage/backstage/blob/master/packages/app-defaults/src/defaults/icons.tsx)                    |
| **SVG String**            | `"<svg>...</svg>"`               | Renders inline SVG                                                                                                                                |
| **Image URL**             | `"https://example.com/icon.png"` | Renders external image. External images might be be restricted to Content Security Policy (CSP) which can be configured in the `app-config.yaml`. |
| **Relative Path**         | `"/homepage/icons/icon.png"`     | Loads the icon from the app’s public folder (if present)                                                                                          |

**Note:**

SVGs must be valid strings when stored inside JSON (use single quotes inside <svg>).

Example JSON file:

```
  [
      {
          "title": "Community",
          "isExpanded": true,
          "links": [
          {
              "iconUrl": "https://img.icons8.com/ios/50/globe--v1.png",
              "label": "Website",
              "url": "https://developers.redhat.com/"
          },
          {
              "iconUrl": "https://img.icons8.com/ios/50/link--v1.png",
              "label": "Blog",
              "url": "https://developers.redhat.com/blog"
          },
          {
              "iconUrl": "github",
              "label": "GitHub",
              "url": "https://github.com/redhat-developer"
          },
          {
              "iconUrl": "https://img.icons8.com/color/48/slack.png",
              "label": "Slack",
              "url": "https://join.slack.com/xyz"
          },
          {
              "iconUrl": "https://img.icons8.com/color/48/youtube-squared.png",
              "label": "Videos for developers",
              "url": "https://developers.redhat.com/videos"
          },
          {
              "iconUrl": "<svg xmlns='http://www.w3.org/2000/svg' xml:space='preserve' width='2048' height='2048' style='shape-rendering:geometricPrecision;text-rendering:geometricPrecision;image-rendering:optimizeQuality;fill-rule:evenodd;clip-rule:evenodd'><defs><style>.fil0{fill:none}.fil4{fill:#bdbdbd;fill-rule:nonzero}</style></defs><g id='Layer_x0020_1'><path class='fil0' d='M0 0h2048v2048H0z'/><path class='fil0' d='M255.999 255.999h1536v1536h-1536z'/><path class='fil0' d='M256 256h1536v1536H256z'/><g id='_342647616'><path id='_342648000' style='fill:#e53935;fill-rule:nonzero' d='m273.04 666.226 737.28-367.843 13.68-6.824 13.68 6.824 737.28 367.843 17.04 8.503v234.834L993.281 1418.52 255.999 909.563V674.729z'/><path id='_342647880' style='fill:#fff' d='M609.28 711.961h829.439V1541.4H609.28z'/><path id='_342647808' style='fill:#c62828;fill-rule:nonzero' d='m1024 1279.73 723.6-361.079 44.4-22.156v859.945H255.999V896.495l44.402 22.156z'/><path id='_342647736' class='fil4' d='M1331.2 896.285H716.716v-61.442H1331.2z'/><path id='_342647688' class='fil4' d='M1203.22 1049.88H844.698v-61.439h358.522z'/></g></g></svg>",
              "label": "Mailing List",
              "url": "https://groups.google.com/g/xyz"
          },
          ]
      }
  ]
```
