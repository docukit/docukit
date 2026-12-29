import { expect, test, type Page } from "@playwright/test";
import { openHome } from "./utils.js";

const roomId = (page: Page) => page.getByTestId("doc-id-input");
const panels = (page: Page) => page.locator("[data-lexical-editor]:visible");
const reference = (page: Page) =>
  page.locator("#reference [data-lexical-editor]");

async function expectAllPanelsToContain(page: Page, text: string) {
  await expect(panels(page).filter({ hasText: text })).toHaveCount(3);
}

test("edits reach every panel in a separate browser profile", async ({
  page: owner,
  browser,
}) => {
  const guest = await browser.newPage();
  try {
    await Promise.all([openHome(owner), openHome(guest)]);
    await expect(panels(owner)).toHaveCount(3);
    await reference(owner).press("Home");
    await owner.keyboard.insertText("Owner before joining. ");
    await expectAllPanelsToContain(owner, "Owner before joining.");

    await roomId(guest).fill(await roomId(owner).inputValue());
    await expectAllPanelsToContain(guest, "Owner before joining.");

    await reference(owner).press("Home");
    await owner.keyboard.insertText("Owner after joining. ");
    await expectAllPanelsToContain(guest, "Owner after joining.");
  } finally {
    await guest.close();
  }
});
