import type { Page } from "@playwright/test";

export interface KeyPressOptions {
  key: string;
  settleMs?: number;
}

export type PressKey = (options: KeyPressOptions) => Promise<void>;

export function createKeyInteraction({
  page,
  pauseScale,
}: {
  page: Pick<Page, "keyboard" | "waitForTimeout">;
  pauseScale: number;
}): PressKey {
  return async ({ key, settleMs = 800 }) => {
    await page.keyboard.press(key, { delay: 80 * pauseScale });
    await page.waitForTimeout(settleMs * pauseScale);
  };
}
