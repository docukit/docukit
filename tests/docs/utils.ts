import type { Page } from "@playwright/test";

/** The editors download when they are close to the screen. */
export async function openHome(page: Page) {
  await page.goto("/");
  await page.getByTestId("home-editors").scrollIntoViewIfNeeded();
}
