# The Plugins Folder

This is where RHDH foundation plugins and their associated modules live, each in
a separate folder of its own.

Foundation i18n lives here as in-tree packages:

- `translations` — NFS `translationsApiModule` and related frontend APIs
- `translations-backend` — `/api/translations` JSON catalog service

See [ADR-0006](../docs/adr/0006-translations-in-foundation-stack.md).

If you want to create a new plugin here, go to your project root directory, run
the command `yarn new`, and follow the on-screen instructions.

You can also check out existing plugins on [the plugin marketplace](https://backstage.io/plugins)!
