import { Context, Layer } from "effect";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "playwright";
import { errors, isHarnessError } from "../../domain.js";
import { SensitiveDataRedactor } from "../../artifacts/redactor.js";
import type { PageAction, PageCondition, PageLocator } from "../types.js";
import { pulseClientEnvironment } from "../pulse/environment.js";

export interface BrowserDiagnostics {
  console: string[];
  pageErrors: string[];
  networkFailures: string[];
}
export class BlackboxBrowser {
  private diagnosticSink?: (tag: string, message: string) => void;
  constructor(
    readonly browser: Browser,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly diagnostics: BrowserDiagnostics,
  ) {}
  setDiagnosticSink(sink: (tag: string, message: string) => void) {
    this.diagnosticSink = sink;
  }
  emitDiagnostic(tag: string, message: string) {
    this.diagnosticSink?.(tag, message);
  }
  locator(spec: PageLocator): Locator {
    switch (spec.by) {
      case "role":
        return this.page.getByRole(
          spec.role as never,
          spec.name ? { name: spec.name, exact: true } : undefined,
        );
      case "label":
        return this.page.getByLabel(spec.value, { exact: true });
      case "text":
        return this.page.getByText(spec.value, { exact: true });
      case "placeholder":
        return this.page.getByPlaceholder(spec.value, { exact: true });
      case "css":
        return this.page.locator(spec.value);
    }
  }
  private async strict(spec: PageLocator): Promise<Locator> {
    const locator = this.locator(spec),
      count = await locator.count();
    if (count === 0)
      throw errors.locatorMissing("locator matched no elements", {
        locator: spec,
      });
    if (count !== 1)
      throw errors.locatorAmbiguous("locator matched multiple elements", {
        locator: spec,
        count,
      });
    return locator;
  }
  async act(action: PageAction, timeoutMs: number): Promise<void> {
    try {
      if (action.type === "navigate") {
        await this.page.goto(action.url, {
          waitUntil: "domcontentloaded",
          timeout: timeoutMs,
        });
        return;
      }
      const l = await this.strict(action.locator);
      if (action.type === "click") await l.click({ timeout: timeoutMs });
      else if (action.type === "fill")
        await l.fill(action.value, { timeout: timeoutMs });
      else if (action.type === "press")
        await l.press(action.key, { timeout: timeoutMs });
      else if (action.type === "selectOption")
        await l.selectOption(action.value, { timeout: timeoutMs });
      else if (action.type === "check") await l.check({ timeout: timeoutMs });
      else await l.uncheck({ timeout: timeoutMs });
    } catch (cause) {
      if (isHarnessError(cause)) throw cause;
      throw errors.action("page action failed", {
        action,
        cause: String(cause),
      });
    }
  }
  async wait(condition: PageCondition, timeoutMs: number): Promise<void> {
    try {
      if (condition.type === "networkIdle")
        await this.page.waitForLoadState("networkidle", { timeout: timeoutMs });
      else if (condition.type === "url")
        await this.page.waitForURL(condition.value, { timeout: timeoutMs });
      else if (condition.type === "textPresent")
        await this.page
          .getByText(condition.value, { exact: false })
          .first()
          .waitFor({ state: "visible", timeout: timeoutMs });
      else if (condition.type === "textAbsent")
        await this.page
          .getByText(condition.value, { exact: false })
          .first()
          .waitFor({ state: "hidden", timeout: timeoutMs });
      else if (
        condition.type === "visible" ||
        condition.type === "hidden" ||
        condition.type === "enabled" ||
        condition.type === "disabled"
      ) {
        const l = await this.strict(condition.locator);
        if (condition.type === "visible" || condition.type === "hidden")
          await l.waitFor({ state: condition.type, timeout: timeoutMs });
        else {
          const wanted = condition.type === "enabled";
          const deadline = Date.now() + timeoutMs;
          while ((await l.isEnabled()) !== wanted) {
            if (Date.now() >= deadline)
              throw new Error("enabled-state wait timed out");
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
      }
    } catch (cause) {
      if (isHarnessError(cause)) throw cause;
      throw errors.condition("page condition was not satisfied", {
        condition,
        cause: String(cause),
      });
    }
  }
  async close() {
    await this.browser.close();
  }
}

export async function launchBrowser(
  routes: { outputSink: string; microphoneSource: string },
  origins: readonly string[],
): Promise<BlackboxBrowser> {
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      ignoreDefaultArgs: ["--mute-audio"],
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--disable-features=AudioServiceOutOfProcess",
        "--use-fake-ui-for-media-stream",
      ],
      env: {
        ...pulseClientEnvironment(),
        PULSE_SINK: routes.outputSink,
        PULSE_SOURCE: routes.microphoneSource,
      },
    });
    const context = await browser.newContext();
    for (const origin of origins)
      await context.grantPermissions(["microphone"], { origin });
    const page = await context.newPage(),
      diagnostics: BrowserDiagnostics = {
        console: [],
        pageErrors: [],
        networkFailures: [],
      };
    const result = new BlackboxBrowser(browser, context, page, diagnostics),
      redactor = new SensitiveDataRedactor();
    page.on("console", (m) => {
      const message = redactor.redactText(`${m.type()}: ${m.text()}`);
      diagnostics.console.push(message);
      result.emitDiagnostic("diagnostic.browserConsole", message);
    });
    page.on("pageerror", (e) => {
      const message = redactor.redactText(e.message);
      diagnostics.pageErrors.push(message);
      result.emitDiagnostic("diagnostic.pageError", message);
    });
    page.on("requestfailed", (r) => {
      const message = `${r.method()} ${redactor.redactUrl(r.url())}: ${redactor.redactText(r.failure()?.errorText ?? "failed")}`;
      diagnostics.networkFailures.push(message);
      result.emitDiagnostic("diagnostic.requestFailed", message);
    });
    return result;
  } catch (cause) {
    await browser?.close().catch(() => undefined);
    throw errors.browser("Chromium launch failed", { cause: String(cause) });
  }
}
export class BlackboxBrowserController extends Context.Tag(
  "BlackboxBrowserController",
)<BlackboxBrowserController, { launch: typeof launchBrowser }>() {}
export const BlackboxBrowserControllerLive = Layer.succeed(
  BlackboxBrowserController,
  BlackboxBrowserController.of({ launch: launchBrowser }),
);
