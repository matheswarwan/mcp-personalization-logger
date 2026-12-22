// End-to-end check of page state capture in a real Chrome with the extension loaded: data
// layer, SDK state, cookies, watches and the screenshot are captured with each event, shown
// in the Explorer's Page state tab (on by default), and nothing is captured once it is switched off. A local server
// plays the site and the Personalization endpoint (host names map to 127.0.0.1).
// Run: node page-state-e2e.mjs
// Needs local port binding and a Chrome launch (run outside the Claude sandbox).
import puppeteer from "puppeteer";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOT_DIR || "";

const sitePage = () => `<!doctype html><html><head><title>Shop</title><script>
window.dataLayer=[{event:"gtm.js","gtm.start":1},{event:"view_item",ecommerce:{items:[{item_id:"SKU1",price:12.5}]}}];
window.digitalData={page:{category:"shoes"}};
window.SalesforceInteractions={
  getAnonymousId:function(){return "anon-e2e-1"},
  getConsents:function(){return [{purpose:"Tracking",status:"Opt In"}]},
  getSitemapResult:function(){return {currentPage:{source:{pageType:"product"}}}},
  sendEvent:function(){window.__SENT__=true}
};
document.cookie="_evga_ab12=anon-e2e-1; path=/";
document.cookie="other=1; path=/";
window.send=function(action){
  var body=btoa(JSON.stringify({action:action,source:{url:location.href,time:Date.now()},user:{anonId:"anon-e2e-1"}}));
  return fetch("http://acme.evergage.com/api2/event/prod?event="+encodeURIComponent(body)).then(function(r){return r.status});
};
window.send("Product View");
</script></head><body style="background:#fff;font:28px sans-serif"><h1>Running shoe</h1><button id="buy" class="btn primary">Add to cart</button>
<script>document.getElementById("buy").addEventListener("click",function(e){
  window.dataLayer.push({event:"add_to_cart","gtm.element":e.target,value:12.5});
  window.digitalData.cart={items:1};
  window.send("Add To Cart");
});</script></body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.indexOf("/api2/event/") === 0) {
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
        return res.end("{}");
      }
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      res.end(sitePage());
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function extensionId(browser) {
  for (let i = 0; i < 80; i++) {
    const t = (await browser.targets()).find((x) => x.type() === "service_worker" && x.url().startsWith("chrome-extension://"));
    if (t) return t.url().split("/")[2];
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("no extension service worker");
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = await startServer();
  const port = server.address().port;
  const browser = await puppeteer.launch({
    headless: process.env.HEADLESS !== "0",
    executablePath: process.env.CHROME_PATH || undefined,
    pipe: true,
    enableExtensions: [EXTENSION_PATH],
    defaultViewport: { width: 1300, height: 900 },
    args: [
      "--no-first-run",
      // The event URL must have no port (the logger looks for "evergage.com/api2/event/").
      `--host-resolver-rules=MAP *.test 127.0.0.1,MAP acme.evergage.com:80 127.0.0.1:${port}`,
      ...(process.env.CHROME_ARGS || "").split(/\s+/).filter(Boolean),
    ],
  });
  const results = [];
  const check = (name, ok, detail) => {
    results.push(ok);
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ": " + detail : ""}`);
  };
  try {
    const id = await extensionId(browser);
    const tools = await browser.newPage();
    const errors = [];
    tools.on("pageerror", (e) => errors.push("tools: " + e.message));
    await tools.goto(`chrome-extension://${id}/tools.html`, { waitUntil: "domcontentloaded" });
    const stored = (keys) => tools.evaluate((k) => chrome.storage.local.get(k), keys === undefined ? null : keys);
    const ask = (message) => tools.evaluate((m) => new Promise((r) => chrome.runtime.sendMessage(m, r)), message);
    const events = async () => {
      const all = await stored();
      const site = Object.keys(all).find((k) => k.indexOf("__mcp_") !== 0);
      return (site ? all[site] : []).map((row) => Object.values(row)[0]);
    };
    const siteUrl = `http://www.site.test:${port}/product`;
    const openSite = async () => {
      const page = await browser.newPage();
      await page.goto(siteUrl, { waitUntil: "load" });
      await page.bringToFront();
      return page;
    };

    const setFields = (values) =>
      tools.evaluate((v) => {
        for (const id of Object.keys(v)) {
          const el = document.getElementById(id);
          if (el.type === "checkbox") el.checked = v[id];
          else el.value = v[id];
          el.dispatchEvent(new Event(el.tagName === "TEXTAREA" || el.type === "text" ? "input" : "change", { bubbles: true }));
        }
      }, values);

    // 1. On by default: data layer, SDK state, SDK cookies and a screenshot after 500 ms.
    await wait(500);
    check("on by default", /^Capturing with each event: data layer \(dataLayer\), SDK state, SDK cookies, screenshots \(after 500 ms\)/.test(await tools.$eval("#capStatus", (el) => el.textContent)), await tools.$eval("#capStatus", (el) => el.textContent));
    let page = await openSite();
    await wait(2200);
    let list = await events();
    let all = await stored();
    const d = list[0] && list[0].pageState;
    const dShot = d && all[d.shot];
    const dCookies = d && d.parts && all[d.parts.cookies];
    check(
      "defaults capture the data layer, SDK state, SDK cookies only, and a delayed screenshot",
      list.length === 1 && !!d && d.dl.counts.dataLayer === 2 && !!d.parts.sdk && !d.parts.watches && dCookies && dCookies.value.cookies.length === 1 && dCookies.value.cookies[0].name === "_evga_ab12" &&
        !!dShot && !!dShot.dataUrl && dShot.delayMs === 500 && dShot.at - dShot.requestedAt >= 500,
      JSON.stringify([d, dShot && { ...dShot, dataUrl: (dShot.dataUrl || "").length }])
    );
    await page.close();
    await ask({ type: "MCP_CLEAR_EVENTS_KEEP_SETTINGS" });

    // Switched off: an event is logged with no page state.
    await tools.bringToFront();
    await setFields({ capDataLayer: false, capSdk: false, capCookies: "off", capShot: false });
    await wait(400);
    check("switched off", (await tools.$eval("#capStatus", (el) => el.textContent)).indexOf("Saved. Off") === 0);
    page = await openSite();
    await wait(1500);
    list = await events();
    check("event logged without page state while off", list.length === 1 && !list[0].pageState, JSON.stringify(list.map((e) => !!e.pageState)));
    await page.close();
    await ask({ type: "MCP_CLEAR_EVENTS_KEEP_SETTINGS" });

    // 2. Turn everything on from the Tools page.
    await tools.bringToFront();
    await setFields({
      capDataLayer: true,
      capLayerNames: "dataLayer, digitalData, utag_data",
      capSdk: true,
      capCookies: "all",
      capWatches: "digitalData.page.category\nSalesforceInteractions.getSitemapResult().currentPage.source.pageType\nnope.x\nalert(1)",
      capShot: true,
      capShotDelay: "200",
    });
    await wait(400);
    const saved = (await stored("__mcp_capture__")).__mcp_capture__;
    check(
      "settings saved from the Tools page",
      saved && saved.dataLayer.enabled && saved.dataLayer.names.length === 3 && saved.sdk && saved.cookies === "all" && saved.watches.length === 3 && saved.screenshot.enabled && saved.screenshot.delayMs === 200,
      JSON.stringify(saved)
    );
    check("an invalid watch is reported", /alert\(1\)/.test(await tools.$eval("#capErrors", (el) => (el.hidden ? "" : el.textContent))));
    if (SHOTS) await tools.screenshot({ path: path.join(SHOTS, "tools-capture.png"), fullPage: true });

    // 3. Two events on one page load, more than a second apart.
    page = await openSite();
    await wait(1800);
    await page.click("#buy");
    await wait(1800);
    list = await events();
    const [first, second] = list;
    const a = first && first.pageState;
    const b = second && second.pageState;
    check("both events have page state", list.length === 2 && !!a && !!b, JSON.stringify(list.map((e) => e.pageState)));
    if (a && b) {
      check("data layer positions", a.dl && b.dl && a.dl.counts.dataLayer === 2 && b.dl.counts.dataLayer === 3 && a.dl.key === b.dl.key, JSON.stringify([a.dl, b.dl]));
      all = await stored();
      const record = all[b.dl.key];
      const entries = record && record.layers.dataLayer.entries;
      check(
        "data layer stored once, with the element made safe",
        entries && entries.length === 3 && entries[2].event === "add_to_cart" && entries[2]["gtm.element"] === "(element <button#buy.btn.primary>)",
        JSON.stringify(entries)
      );
      check("the missing data layer is named", JSON.stringify(a.missing) === '["utag_data"]', JSON.stringify(a.missing));
      const objA = all[a.parts.layers] && all[a.parts.layers].value;
      const objB = all[b.parts.layers] && all[b.parts.layers].value;
      check("object data layer: a new snapshot when it changed", a.parts.layers !== b.parts.layers && objA && !objA.digitalData.cart && objB && objB.digitalData.cart.items === 1);
      const sdk = all[a.parts.sdk] && all[a.parts.sdk].value;
      check(
        "SDK state read, and stored once for both events",
        a.parts.sdk === b.parts.sdk && sdk && sdk.SalesforceInteractions["getAnonymousId()"] === "anon-e2e-1" && sdk.SalesforceInteractions["getSitemapResult()"].currentPage.source.pageType === "product",
        JSON.stringify(sdk)
      );
      const sent = await page.evaluate(() => !!window.__SENT__);
      check("no SDK function that sends was called", sent === false);
      const cookies = all[a.parts.cookies] && all[a.parts.cookies].value;
      check(
        "cookies read, SDK cookie first, stored once",
        a.parts.cookies === b.parts.cookies && cookies && cookies.cookies.length === 2 && cookies.cookies[0].name === "_evga_ab12" && cookies.cookies[0].sdk === true,
        JSON.stringify(cookies)
      );
      const watches = all[a.parts.watches] && all[a.parts.watches].value;
      check(
        "watches read, with the error for the missing one",
        watches && watches[0].value === "shoes" && watches[1].value === "product" && /nope is undefined/.test(watches[2].error),
        JSON.stringify(watches)
      );
      const shotA = all[a.shot];
      check(
        "screenshots taken after the wait, and scaled",
        !!shotA && !!all[b.shot] && a.shot !== b.shot && shotA.dataUrl.indexOf("data:image/jpeg;base64,") === 0 && shotA.width <= 1280 && shotA.width > 100 && shotA.delayMs === 200 && shotA.at - shotA.requestedAt >= 200,
        JSON.stringify([a.shot, a.shotNote, b.shot, b.shotNote, shotA && shotA.width, shotA && shotA.height, shotA && shotA.dataUrl.length])
      );
    }

    // 4. An event from a background tab has state but no screenshot.
    await tools.bringToFront();
    await wait(1200);
    await page.evaluate(() => window.send("Background Event"));
    await wait(1500);
    list = await events();
    const bg = list[2] && list[2].pageState;
    check("background tab: state without a screenshot, with the reason", !!bg && !bg.shot && /background/.test(bg.shotNote || "") && bg.dl.counts.dataLayer === 3, JSON.stringify(bg));

    // 5. The Explorer shows it.
    const ex = await browser.newPage();
    ex.on("pageerror", (e) => errors.push("explorer: " + e.message));
    await ex.goto(`chrome-extension://${id}/fullscreen.html`, { waitUntil: "domcontentloaded" });
    await ex.waitForSelector(".fs-event");
    const rowBadges = await ex.$$eval(".fs-event .ps-badge", (els) => els.map((el) => el.textContent));
    check("rows carry the page state badge", rowBadges.length === 3 && rowBadges.includes("state + shot") && rowBadges.includes("state"), JSON.stringify(rowBadges));
    await ex.evaluate(() => {
      const row = [...document.querySelectorAll(".fs-event")].find((el) => /Add To Cart/.test(el.textContent));
      row.click();
    });
    await ex.waitForSelector('[data-detail-tab="state"]');
    await ex.click('[data-detail-tab="state"]');
    await ex.waitForSelector("#fsResponseMount .ps-entry");
    await wait(300);
    const view = await ex.evaluate(() => {
      const m = document.getElementById("fsResponseMount");
      return {
        text: m.innerText,
        img: !!m.querySelector(".ps-shot img") && m.querySelector(".ps-shot img").naturalWidth,
        newEntries: m.querySelectorAll(".ps-entry-new").length,
        openJson: m.querySelectorAll(".ps-entry[open] .json-viewer").length,
        earlier: !!m.querySelector(".ps-earlier"),
        cookieRows: [...m.querySelectorAll("td")].filter((td) => /_evga_ab12/.test(td.textContent)).length,
      };
    });
    check(
      "Page state tab: one new entry since the previous event, earlier ones folded, screenshot shown",
      view.newEntries === 1 && view.openJson === 1 && view.earlier && view.img > 100 && /1 pushed since the previous event on this page \(Product View/.test(view.text),
      JSON.stringify({ ...view, text: view.text.slice(0, 300) })
    );
    check("Page state tab: cookies, SDK state, watches and the changed object", view.cookieRows === 1 && /getAnonymousId\(\)/.test(view.text) && /nope is undefined/.test(view.text) && /digitalData\s*changed/i.test(view.text) && /same as the previous event/.test(view.text), view.text.slice(0, 1500));
    if (SHOTS) {
      await ex.screenshot({ path: path.join(SHOTS, "explorer-page-state.png") });
      await ex.evaluate(() => document.querySelector("#fsResponseMount .ps-actions").scrollIntoView());
      await ex.screenshot({ path: path.join(SHOTS, "explorer-page-state-2.png") });
    }

    // Copy JSON takes what the tab shows.
    const copied = await ex.evaluate(async () => {
      let text = "";
      navigator.clipboard.writeText = async (t) => void (text = t);
      document.getElementById("BtnCopyJson").click();
      for (let i = 0; i < 40 && !text; i++) await new Promise((r) => setTimeout(r, 50));
      return text;
    });
    let copiedData = null;
    try {
      copiedData = JSON.parse(copied);
    } catch (_) {}
    check("Copy JSON on the tab gives the page state", !!copiedData && copiedData.dataLayers.dataLayer.entries.length === 3 && copiedData.cookies.length === 2 && !!copiedData.screenshot.width, copied.slice(0, 200));

    // Export with page state: compact data layer, cookie values masked.
    const exported = await ex.evaluate(async () => {
      let text = "";
      navigator.clipboard.writeText = async (t) => void (text = t);
      // "Include page state" is ticked by default.
      if (!document.getElementById("fsExportState").checked) return "page state not included by default";
      // Tick every event, then Copy JSON in the selection bar.
      document.getElementById("fsCheckAll").click();
      document.querySelector('[data-sel="copy-json"]').click();
      for (let i = 0; i < 60 && !text; i++) await new Promise((r) => setTimeout(r, 50));
      return text;
    });
    let model = null;
    try {
      model = JSON.parse(exported);
    } catch (_) {}
    const cart = model && model.events.find((e) => e.action === "Add To Cart");
    check(
      "export includes page state: only the new entries, cookie values masked",
      !!cart && cart.pageState.dataLayers.dataLayer.pushedSincePreviousCapturedEvent.length === 1 && cart.pageState.cookies.every((c) => c.value === "[masked]"),
      exported.slice(0, 200)
    );

    // The event panel downloads this event as HTML and JSON, screenshot included.
    const downloads = await ex.evaluate(async () => {
      const blobs = [];
      const create = URL.createObjectURL;
      URL.createObjectURL = (blob) => (blobs.push(blob), create.call(URL, blob));
      const out = {};
      for (const kind of ["html", "json", "md"]) {
        const before = blobs.length;
        document.querySelector('[data-event-dl="' + kind + '"]').click();
        for (let i = 0; i < 60 && blobs.length === before; i++) await new Promise((r) => setTimeout(r, 50));
        out[kind] = blobs.length > before ? await blobs[blobs.length - 1].text() : "";
      }
      URL.createObjectURL = create;
      return out;
    });
    check(
      "event panel: Download HTML holds the screenshot, data layer, SDK state and cookies",
      downloads.html.split('<img class="shot"').length === 2 && /add_to_cart/.test(downloads.html) && /getAnonymousId\(\)/.test(downloads.html) && /_evga_ab12/.test(downloads.html) && /\[masked\]/.test(downloads.html),
      String(downloads.html.length)
    );
    let oneEvent = null;
    try {
      oneEvent = JSON.parse(downloads.json).events[0];
    } catch (_) {}
    check(
      "event panel: Download JSON holds every data layer entry and the screenshot",
      !!oneEvent && oneEvent.action === "Add To Cart" && oneEvent.pageState.dataLayers.dataLayer.entries.length === 3 && oneEvent.pageState.screenshot.dataUrl.indexOf("data:image/jpeg;base64,") === 0,
      downloads.json.slice(0, 120)
    );
    check("event panel: Download MD holds the page state without the image", /Page state when it was sent/.test(downloads.md) && /add_to_cart/.test(downloads.md) && !/data:image/.test(downloads.md), String(downloads.md.length));

    // 6. The popup shows the tab too.
    const popup = await browser.newPage();
    popup.on("pageerror", (e) => errors.push("popup: " + e.message));
    await popup.setViewport({ width: 420, height: 600 });
    await popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: "domcontentloaded" });
    await popup.waitForSelector(".pp-row");
    await popup.evaluate(() => [...document.querySelectorAll(".pp-row")].find((el) => /Add To Cart/.test(el.textContent)).click());
    await popup.waitForSelector('[data-detail-tab="state"]');
    await popup.click('[data-detail-tab="state"]');
    await popup.waitForSelector(".pp-response .ps-entry");
    check("popup shows the Page state tab", (await popup.$$eval(".pp-response .ps-entry-new", (els) => els.length)) === 1);
    if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, "popup-page-state.png"), fullPage: true });

    // 7. Usage, delete, and Clear all keeps the capture settings.
    const usage = await ask({ type: "MCP_PAGE_STATE_USAGE" });
    check("usage counts what is stored", usage.ok && usage.shots === 2 && usage.pages === 1 && usage.snaps >= 4 && usage.bytes > 1000, JSON.stringify(usage));
    const cleared = await ask({ type: "MCP_CLEAR_PAGE_STATE" });
    const after = await ask({ type: "MCP_PAGE_STATE_USAGE" });
    check("delete captured page state", cleared.ok && cleared.removed === usage.shots + usage.pages + usage.snaps && after.shots + after.pages + after.snaps === 0 && (await events()).length === 3, JSON.stringify([cleared, after]));
    await ask({ type: "MCP_CLEAR_EVENTS_KEEP_SETTINGS" });
    const kept = (await stored("__mcp_capture__")).__mcp_capture__;
    check("Clear all keeps the capture settings", (await events()).length === 0 && !!kept && kept.screenshot.enabled === true, JSON.stringify(kept));

    check("no page errors", errors.length === 0, errors.join(" | "));
  } finally {
    await browser.close();
    server.close();
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
