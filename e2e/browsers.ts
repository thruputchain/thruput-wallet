import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page as PwPage } from "playwright";
import { Builder, By, type WebDriver } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";

/** One page or window, in either browser. */
export interface Page {
  url(): Promise<string>;
  /** Run the body of an async function in the page, and return its result. */
  evaluate<T>(body: string): Promise<T>;
  click(buttonText: string): Promise<void>;
  /** The text of the element with this `data-testid`. */
  text(testId: string): Promise<string>;
  /** The visible text of the whole page. */
  bodyText(): Promise<string>;
}

/** A browser with the wallet extension installed. */
export interface WalletBrowser {
  name: "chromium" | "firefox";
  /** A URL inside the extension, for example `popup.html`. */
  extensionUrl(path: string): string;
  open(url: string): Promise<Page>;
  /** Wait for a page that the extension or a site opened. */
  waitForPage(urlPart: string): Promise<Page>;
  close(): Promise<void>;
}

const ROOT = join(import.meta.dirname, "..");

export function launch(name: string | undefined): Promise<WalletBrowser> {
  if (name === "firefox") return launchFirefox();
  return launchChromium();
}

/** Run a script in the page, with the result as a JSON string. */
const wrap = (body: string) => `(async () => { ${body} })()`;

async function launchChromium(): Promise<WalletBrowser> {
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
    },
  );
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;

  const wrapPage = (page: PwPage): Page => ({
    url: async () => page.url(),
    evaluate: (body) => page.evaluate(wrap(body)),
    click: (text) =>
      page.getByRole("button", { name: text, exact: true }).click(),
    text: async (testId) =>
      (await page.getByTestId(testId).textContent()) ?? "",
    bodyText: () => page.locator("body").innerText(),
  });

  return {
    name: "chromium",
    extensionUrl: (path) => `chrome-extension://${extensionId}/${path}`,
    async open(url) {
      const page = await context.newPage();
      await page.goto(url);
      return wrapPage(page);
    },
    async waitForPage(urlPart) {
      const found =
        context.pages().find((page) => page.url().includes(urlPart)) ??
        (await context.waitForEvent("page", {
          predicate: (page) => page.url().includes(urlPart),
          timeout: 15_000,
        }));
      await found.waitForLoadState();
      return wrapPage(found);
    },
    async close() {
      await context.close();
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

/** A fixed internal UUID, so that extension URLs are known in advance. */
const FIREFOX_UUID = "5f0f2b6e-6d5b-4c7e-9a52-1b0f8f3c2a10";
const GECKO_ID = "wallet@thruput.network";

async function launchFirefox(): Promise<WalletBrowser> {
  const options = new firefox.Options()
    .addArguments("-headless")
    .setPreference(
      "extensions.webextensions.uuids",
      JSON.stringify({ [GECKO_ID]: FIREFOX_UUID }),
    );
  const driver: WebDriver = await new Builder()
    .forBrowser("firefox")
    .setFirefoxOptions(options)
    .build();
  await (driver as unknown as firefox.Driver).installAddon(
    join(ROOT, ".output/thruput-wallet-0.1.0-firefox.zip"),
    true,
  );

  // WebDriver acts on one window at a time: switch before each action.
  const wrapWindow = (handle: string): Page => {
    const focus = () => driver.switchTo().window(handle);
    return {
      url: async () => {
        await focus();
        return driver.getCurrentUrl();
      },
      async evaluate<T>(body: string) {
        await focus();
        const result = (await driver.executeAsyncScript(
          `const done = arguments[arguments.length - 1];
           ${wrap(body)}.then(
             (value) => done({ value }),
             (error) => done({ error: String(error) }),
           );`,
        )) as { value?: T; error?: string };
        if (result.error) throw new Error(result.error);
        return result.value as T;
      },
      async click(text) {
        await focus();
        await driver
          .findElement(By.xpath(`//button[normalize-space()='${text}']`))
          .click();
      },
      async text(testId) {
        await focus();
        return driver
          .findElement(By.css(`[data-testid="${testId}"]`))
          .getText();
      },
      async bodyText() {
        await focus();
        return driver.findElement(By.css("body")).getText();
      },
    };
  };

  return {
    name: "firefox",
    extensionUrl: (path) => `moz-extension://${FIREFOX_UUID}/${path}`,
    async open(url) {
      await driver.switchTo().newWindow("tab");
      await driver.get(url);
      return wrapWindow(await driver.getWindowHandle());
    },
    async waitForPage(urlPart) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        for (const handle of await driver.getAllWindowHandles()) {
          await driver.switchTo().window(handle);
          if ((await driver.getCurrentUrl()).includes(urlPart))
            return wrapWindow(handle);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`No page with ${urlPart}`);
    },
    close: () => driver.quit(),
  };
}
