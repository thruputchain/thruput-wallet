import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page as PwPage } from "playwright";

/** One page or window. */
export interface Page {
  url(): Promise<string>;
  /** Run the body of an async function in the page, and return its result. */
  evaluate<T>(body: string): Promise<T>;
  click(buttonText: string): Promise<void>;
  /** Type into the field with this label. */
  fill(label: string, value: string): Promise<void>;
  /** Tick the checkbox with this label. */
  check(label: string): Promise<void>;
  /** Choose an option, by its text, in the select with this label. */
  select(label: string, option: string): Promise<void>;
  /** The text of the element with this `data-testid`. */
  text(testId: string): Promise<string>;
  /** The visible text of the whole page. */
  bodyText(): Promise<string>;
  /** Load the page again, as a navigation. */
  reload(): Promise<void>;
  /** Go to another URL in the same tab. */
  navigate(url: string): Promise<void>;
  /** Go back one page in the tab's history, as the Back button does. */
  back(): Promise<void>;
  /** Close the page, as the user would. */
  close(): Promise<void>;
  isClosed(): Promise<boolean>;
  /** Show the page in a light or dark color scheme. */
  colorScheme(scheme: "light" | "dark"): Promise<void>;
}

/** A browser with the wallet extension installed. */
export interface WalletBrowser {
  /**
   * The wallet tab that the extension opens on install. Tests call wallet
   * operations from it.
   */
  walletPage(): Promise<Page>;
  open(url: string): Promise<Page>;
  /** Wait for a page that the extension or a site opened. */
  waitForPage(urlPart: string): Promise<Page>;
  close(): Promise<void>;
}

const ROOT = join(import.meta.dirname, "..");

/** Run a script in the page, with the result as a JSON string. */
const wrap = (body: string) => `(async () => { ${body} })()`;

/** Start Chromium with the built extension in a new, empty profile. */
export async function launch(): Promise<WalletBrowser> {
  const extension = join(ROOT, ".output/chrome-mv3");
  const profile = mkdtempSync(join(tmpdir(), "thruput-wallet-chromium-"));
  const context: BrowserContext = await chromium.launchPersistentContext(
    profile,
    {
      // The new headless mode loads extensions; the headless shell does not.
      channel: "chromium",
      headless: true,
      ...(process.env.CHROMIUM_PATH && {
        executablePath: process.env.CHROMIUM_PATH,
      }),
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
      // Playwright turns the back-forward cache off. Users have it on, and
      // a page restored from it must still reach the wallet.
      ignoreDefaultArgs: ["--disable-back-forward-cache"],
    },
  );
  let extensionId: string;
  try {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker"));
    extensionId = new URL(worker.url()).host;
  } catch (error) {
    // The caller gets no browser to close, so close it here.
    await context.close();
    rmSync(profile, { recursive: true, force: true });
    throw error;
  }

  const wrapPage = (page: PwPage): Page => ({
    url: async () => page.url(),
    evaluate: (body) => page.evaluate(wrap(body)),
    click: async (text) => {
      try {
        await page.getByRole("button", { name: text, exact: true }).click();
      } catch (error) {
        // A button that closes its own window, such as an approval, can
        // close the page before the click finishes.
        if (!page.isClosed()) throw error;
      }
    },
    fill: (label, value) => page.getByLabel(label, { exact: true }).fill(value),
    check: (label) => page.getByLabel(label, { exact: true }).check(),
    select: async (label, option) => {
      await page
        .getByLabel(label, { exact: true })
        .selectOption({ label: option });
    },
    text: async (testId) =>
      (await page.getByTestId(testId).textContent()) ?? "",
    bodyText: () => page.locator("body").innerText(),
    reload: async () => {
      await page.reload();
    },
    navigate: async (url) => {
      await page.goto(url);
    },
    back: async () => {
      // A page restored from the back-forward cache fires no load event.
      await page.goBack({ waitUntil: "commit" });
    },
    close: () => page.close(),
    isClosed: async () => page.isClosed(),
    colorScheme: (scheme) => page.emulateMedia({ colorScheme: scheme }),
  });

  async function waitForPage(urlPart: string): Promise<Page> {
    // A new window's URL can still be blank when its page event fires, so
    // poll the open pages instead.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const found = context
        .pages()
        .find((page) => page.url().includes(urlPart));
      if (found) {
        await found.waitForLoadState();
        return wrapPage(found);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`No page with ${urlPart}`);
  }

  return {
    walletPage: () =>
      waitForPage(`chrome-extension://${extensionId}/popup.html`),
    async open(url) {
      const page = await context.newPage();
      await page.goto(url);
      return wrapPage(page);
    },
    waitForPage,
    async close() {
      await context.close();
      rmSync(profile, { recursive: true, force: true });
    },
  };
}
