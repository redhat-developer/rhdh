import { test } from "../coverage/test";

export type ColorScheme = "light" | "dark";

/**
 * A visual suite: `body` runs once per theme, inside a describe that sets the
 * browser's color scheme. No theme is stored for a new session, so the app
 * follows prefers-color-scheme.
 */
export function describeInBothThemes(
  title: string,
  component: string,
  body: (colorScheme: ColorScheme) => void,
): void {
  test.describe(`Visual regression: ${title}`, () => {
    test.beforeAll(() => {
      test.info().annotations.push({ type: "component", description: component });
    });

    for (const colorScheme of ["light", "dark"] as const) {
      test.describe(`${colorScheme} theme`, () => {
        test.use({ colorScheme });
        body(colorScheme);
      });
    }
  });
}
