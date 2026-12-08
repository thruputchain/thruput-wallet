import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page as PwPage } from "playwright";
import { Builder, By, until, type WebDriver } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";

/** One page or window, in either browser. */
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
  /**
   * Show the page in a light or dark color scheme. Only Chromium can switch
   * a running page; Firefox keeps its default scheme.
   */
  colorScheme?(scheme: "light" | "dark"): Promise<void>;
}

/** A browser with the wallet extension installed. */
export interface WalletBrowser {
  name: "chromium" | "firefox";
  /**
   * The wallet tab that the extension opens on install. Tests call wallet
   * operations from it. Firefox's WebDriver cannot open extension URLs.
   */
  walletPage(): Promise<Page>;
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
    name: "chromium",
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

/** How long Firefox actions wait for an element to appear. */
const ELEMENT_TIMEOUT_MS = 10_000;

/** A fixed internal UUID, so that extension URLs are known in advance. */
const FIREFOX_UUID = "5f0f2b6e-6d5b-4c7e-9a52-1b0f8f3c2a10";
const GECKO_ID = "wallet@thruput.network";

async function launchFirefox(): Promise<WalletBrowser> {
  // Firefox treats extension pages as privileged, and its WebDriver refuses
  // to touch them unless system access is on. This affects only the
  // throwaway test profile.
  process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = "1";
  // Find the package first, so a missing build never starts Firefox.
  const addon = firefoxPackage();
  const options = new firefox.Options()
    .addArguments("-headless")
    .setPreference(
      "extensions.webextensions.uuids",
      JSON.stringify({ [GECKO_ID]: FIREFOX_UUID }),
    );
  const driver: WebDriver = await new Builder()
    .forBrowser("firefox")
    .setFirefoxOptions(options)
    .setFirefoxService(
      new firefox.ServiceBuilder().addArguments("--allow-system-access"),
    )
    .build();
  try {
    await (driver as unknown as firefox.Driver).installAddon(addon, true);
  } catch (error) {
    // The caller gets no browser to close, so close it here.
    await driver.quit();
    throw error;
  }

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
        // Wait for the button, as Playwright does: a page can still be
        // rendering after a load or a reload.
        const button = await driver.wait(
          until.elementLocated(
            // Icon buttons have only an accessible name.
            By.xpath(
              `//button[normalize-space()='${text}' or @aria-label='${text}']`,
            ),
          ),
          ELEMENT_TIMEOUT_MS,
        );
        // Bring it to the middle of the view: a sticky bar can cover the
        // bottom edge, where WebDriver scrolls by default.
        await driver.executeScript(
          "arguments[0].scrollIntoView({ block: 'center' });",
          button,
        );
        await button.click();
      },
      async fill(label, value) {
        await focus();
        const element = await driver.wait(
          until.elementLocated(
            By.xpath(`//label[normalize-space()='${label}']`),
          ),
          ELEMENT_TIMEOUT_MS,
        );
        const id = await element.getAttribute("for");
        if (!id) throw new Error(`The label ${label} names no field`);
        const field = driver.findElement(By.id(id));
        await field.clear();
        await field.sendKeys(value);
      },
      async check(label) {
        await focus();
        const element = await driver.wait(
          until.elementLocated(
            By.xpath(`//label[normalize-space()='${label}']`),
          ),
          ELEMENT_TIMEOUT_MS,
        );
        const id = await element.getAttribute("for");
        if (!id) throw new Error(`The label ${label} names no field`);
        const box = driver.findElement(By.id(id));
        if (!(await box.isSelected())) await box.click();
      },
      async select(label, option) {
        await focus();
        const element = await driver.wait(
          until.elementLocated(
            By.xpath(`//label[normalize-space()='${label}']`),
          ),
          ELEMENT_TIMEOUT_MS,
        );
        const id = await element.getAttribute("for");
        if (!id) throw new Error(`The label ${label} names no field`);
        // The options can load after the field.
        const choice = await driver.wait(
          until.elementLocated(
            By.xpath(
              `//select[@id='${id}']/option[normalize-space()='${option}']`,
            ),
          ),
          ELEMENT_TIMEOUT_MS,
        );
        await choice.click();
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
      async reload() {
        await focus();
        await driver.navigate().refresh();
      },
      async navigate(url) {
        await focus();
        await driver.navigate().to(url);
      },
      async back() {
        await focus();
        await driver.navigate().back();
      },
      async close() {
        await focus();
        await driver.close();
      },
      isClosed: async () =>
        !(await driver.getAllWindowHandles()).includes(handle),
    };
  };

  async function waitForPage(urlPart: string): Promise<Page> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      for (const handle of await driver.getAllWindowHandles()) {
        try {
          await driver.switchTo().window(handle);
          if ((await driver.getCurrentUrl()).includes(urlPart))
            return wrapWindow(handle);
        } catch {
          // The window closed while we looked at it.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`No page with ${urlPart}`);
  }

  return {
    name: "firefox",
    walletPage: () => waitForPage(`moz-extension://${FIREFOX_UUID}/popup.html`),
    async open(url) {
      await driver.switchTo().newWindow("tab");
      await driver.get(url);
      return wrapWindow(await driver.getWindowHandle());
    },
    waitForPage,
    close: () => driver.quit(),
  };
}

/** The Firefox package that `wxt zip -b firefox` built. */
function firefoxPackage(): string {
  const output = join(ROOT, ".output");
  const name = readdirSync(output).find((file) =>
    file.endsWith("-firefox.zip"),
  );
  if (!name)
    throw new Error("Build the Firefox package first: npm run e2e:build");
  return join(output, name);
}
