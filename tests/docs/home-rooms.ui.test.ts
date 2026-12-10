import { expect, test, type Page } from "@playwright/test";
import { ulid } from "ulid";

const intro = "This is a Lexical editor.";
const roomId = (page: Page) => page.getByTestId("doc-id-input");
const reference = (page: Page) =>
  page.locator("#reference [data-lexical-editor]");

async function writeInReference(page: Page, text: string) {
  await reference(page).press("Home");
  await page.keyboard.insertText(text);
}

test("opening a room does not insert a second copy of its starting content", async ({
  page: owner,
  browser,
}) => {
  const guest = await browser.newPage();
  try {
    await Promise.all([owner.goto("/"), guest.goto("/")]);
    await expect(reference(owner)).toContainText(intro);
    await writeInReference(owner, "Owner already edited. ");
    await roomId(guest).fill(await roomId(owner).inputValue());

    const editors = guest.locator("[data-lexical-editor]:visible");
    await expect(
      editors.filter({ hasText: "Owner already edited." }),
    ).toHaveCount(3);
    for (const editor of await editors.all()) {
      await expect(editor.locator("h1")).toHaveCount(1);
    }
  } finally {
    await guest.close();
  }
});

test("New creates a room offline and reopening a local room keeps its edits", async ({
  page,
}) => {
  await page.goto("/");
  await expect(reference(page)).toContainText(intro);
  const firstId = await roomId(page).inputValue();
  for (const panel of ["reference", "otherTab", "otherDevice"]) {
    await page.getByTestId(`${panel}-connection-toggle`).click();
  }
  await writeInReference(page, "Offline change. ");
  await page.getByTestId("new-doc-button").click();

  await expect(roomId(page)).not.toHaveValue(firstId);
  await expect(reference(page)).toHaveText(/This is a Lexical editor\./);
  await expect(reference(page)).not.toContainText("Offline change.");

  await roomId(page).fill(firstId);
  await expect(reference(page)).toContainText("Offline change.");
  await expect(reference(page).locator("h1")).toHaveCount(1);
});

test("opening an unknown ID never creates a room", async ({ page }) => {
  await page.goto("/");
  await expect(reference(page)).toContainText(intro);
  const unknownId = ulid().toLowerCase();

  await roomId(page).fill(unknownId);
  await expect(page.locator("#reference").getByRole("status")).toHaveText(
    "Document not found.",
  );
  await expect(reference(page)).toHaveCount(0);

  await page.reload();
  await expect(roomId(page)).not.toHaveValue(unknownId);
  await expect(reference(page)).toContainText(intro);
});
