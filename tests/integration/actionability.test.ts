import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { BlackboxBrowser } from "../../src/blackbox/browser/controller.js";

describe("viewport actionability", () => {
  let controller: BlackboxBrowser;
  beforeEach(async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 640, height: 480 },
    });
    const page = await context.newPage();
    controller = new BlackboxBrowser(browser, context, page, {
      console: [],
      pageErrors: [],
      networkFailures: [],
    });
    await page.setContent(`
      <div role="status">Listening</div>
      <button id="ready" onclick="this.textContent='Activated'">Ready</button>
      <button id="translated" style="transform:translateX(-2000px)">Start recording</button>
      <fieldset disabled><button id="disabled">Disabled</button></fieldset>
      <div inert><button>Inert</button></div>
      <div style="opacity:0"><button>Transparent</button></div>
      <div style="height:0;overflow:hidden"><button>Clipped</button></div>
      <button style="display:none">Hidden</button>
      <div style="position:relative;width:150px;height:40px">
        <button id="covered">Covered</button>
        <div style="position:absolute;inset:0"></div>
      </div>
      <div id="scroller" style="height:50px;overflow:auto"><div style="height:200px"></div><button id="nested">Nested</button></div>
      <div style="height:1000px"></div><button id="below">Below</button>
    `);
  });
  afterEach(async () => {
    await controller?.close();
  });

  it("advertises only actionable controls and exposes unavailable states on request", async () => {
    const controls = await controller.interactiveElements();
    expect(controls.map((x) => x.name)).toEqual(["Ready"]);
    const all = await controller.interactiveElements(true);
    expect(all.find((x) => x.name === "Start recording")).toMatchObject({
      present: true,
      visibleInViewport: false,
      enabled: true,
      actionable: false,
    });
    expect(all.find((x) => x.name === "Disabled")).toMatchObject({
      visibleInViewport: true,
      enabled: false,
      actionable: false,
    });
    expect(all.find((x) => x.name === "Covered")).toMatchObject({
      visibleInViewport: true,
      actionable: false,
    });
  });

  it("rejects hidden clicks and key presses, then activates a focusable visible control", async () => {
    for (const action of [
      {
        type: "click" as const,
        locator: { by: "css" as const, value: "#translated" },
      },
      {
        type: "press" as const,
        locator: { by: "css" as const, value: "#translated" },
        key: "Enter",
      },
      {
        type: "press" as const,
        locator: { by: "css" as const, value: "#disabled" },
        key: "Enter",
      },
    ])
      await expect(controller.act(action, 500)).rejects.toMatchObject({
        _tag: "PageActionError",
      });
    await controller.act(
      { type: "press", locator: { by: "css", value: "#ready" }, key: "Enter" },
      500,
    );
    expect(await controller.page.locator("#ready").innerText()).toBe(
      "Activated",
    );
  });

  it("waits for a transformed element to enter the viewport and times out when it does not", async () => {
    const condition = {
      type: "visibleInViewport" as const,
      locator: { by: "css" as const, value: "#translated" },
    };
    await expect(controller.wait(condition, 100)).rejects.toMatchObject({
      _tag: "PageConditionError",
    });
    const waiting = controller.wait(condition, 2000);
    await controller.page.locator("#translated").evaluate((el) => {
      (el as HTMLElement).style.transform = "none";
    });
    await waiting;
    const appearing = controller.wait(
      { type: "visibleInViewport", locator: { by: "css", value: "#new" } },
      2000,
    );
    await controller.page.evaluate(() => {
      const button = document.createElement("button");
      button.id = "new";
      document.body.prepend(button);
      button.textContent = "New";
    });
    await appearing;
  });

  it("scrolls the page and nested containers and resizes the viewport", async () => {
    await controller.act(
      {
        type: "scroll",
        locator: { by: "css", value: "#scroller" },
        deltaX: 0,
        deltaY: 200,
      },
      500,
    );
    await controller.wait(
      { type: "visibleInViewport", locator: { by: "css", value: "#nested" } },
      500,
    );
    await controller.act({ type: "scroll", deltaX: 0, deltaY: 1200 }, 500);
    await controller.wait(
      { type: "visibleInViewport", locator: { by: "css", value: "#below" } },
      500,
    );
    await controller.act(
      { type: "setViewport", viewport: { width: 800, height: 600 } },
      500,
    );
    expect(controller.page.viewportSize()).toEqual({ width: 800, height: 600 });
  });
});
