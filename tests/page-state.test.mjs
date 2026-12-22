import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const P = require("../js/page-state.js");
const E = require("../js/events.js");
const X = require("../js/exporters.js");

/** Runs collectPageState against a fake window, as executeScript would in the page. */
async function collect(win, settings) {
  const before = globalThis.window;
  globalThis.window = win;
  try {
    return JSON.parse(JSON.stringify(await P.collectPageState(P.pageOptions(P.mergeSettings(settings)))));
  } finally {
    globalThis.window = before;
  }
}

test("capture is on by default, a saved switch is kept, and settings are cleaned", () => {
  const s = P.mergeSettings(null);
  assert.equal(P.isOn(s), true);
  assert.deepEqual(s, {
    dataLayer: { enabled: true, names: ["dataLayer"] },
    sdk: true,
    cookies: "sdk",
    watches: [],
    screenshot: { enabled: true, keep: 200, delayMs: 500 },
  });
  const off = P.mergeSettings({ dataLayer: { enabled: false }, sdk: false, cookies: "off", screenshot: { enabled: false, delayMs: 0 } });
  assert.equal(P.isOn(off), false);
  assert.equal(off.screenshot.delayMs, 0);
  assert.equal(P.mergeSettings({ screenshot: { delayMs: 99999 } }).screenshot.delayMs, 5000);
  assert.equal(P.mergeSettings({ screenshot: { delayMs: "" } }).screenshot.delayMs, 500);
  assert.equal(P.mergeSettings({ screenshot: { delayMs: -5 } }).screenshot.delayMs, 0);
  const t = P.mergeSettings({
    dataLayer: { enabled: true, names: ["window.digitalData", "bad name", "fn()"] },
    cookies: "everything",
    watches: ["a.b", "a.b", "alert(1)", " utag.data ['page_type'] "],
    screenshot: { enabled: true, keep: 5 },
  });
  assert.deepEqual(t.dataLayer.names, ["digitalData"]);
  assert.equal(t.cookies, "sdk");
  assert.deepEqual(t.watches, ["a.b", 'utag.data.page_type']);
  assert.equal(t.screenshot.keep, 10);
  assert.equal(P.isOn(t), true);
  assert.equal(P.needsPage(P.mergeSettings({ dataLayer: { enabled: false }, sdk: false, cookies: "sdk" })), false);
});

test("parseWatchPath accepts paths and zero-argument calls, nothing else", () => {
  assert.deepEqual(P.parseWatchPath("SalesforceInteractions.getSitemapResult().currentPage").steps, [
    { p: "SalesforceInteractions" },
    { p: "getSitemapResult" },
    { c: 1 },
    { p: "currentPage" },
  ]);
  assert.equal(P.parseWatchPath('window.dataLayer[0]["gtm.start"];').text, 'dataLayer[0]["gtm.start"]');
  for (const bad of ["", "1abc", "a.b(1)", "a + b", "a.b = 1", "fetch('/x')", "a;b", "a[b]", "(function(){})()"]) {
    assert.equal(P.parseWatchPath(bad).ok, false, bad);
  }
  const list = P.parsePathList("a.b\n\nx y\nc()", {});
  assert.deepEqual(list.paths, ["a.b", "c()"]);
  assert.equal(list.errors[0].line, 3);
});

test("a data layer array is sent once: each read returns only what was pushed since", async () => {
  const win = { location: { href: "https://shop.example/p/1" }, dataLayer: [{ event: "gtm.js" }, { event: "view_item" }] };
  const on = { dataLayer: { enabled: true, names: ["dataLayer", "digitalData", "nope"] } };
  const first = await collect(win, on);
  assert.match(first.pageId, /^[0-9a-z]{8,32}$/);
  assert.deepEqual(first.layers[0], { name: "dataLayer", kind: "array", from: 0, total: 2, entries: [{ event: "gtm.js" }, { event: "view_item" }], gap: false });
  assert.deepEqual(first.layers[1], { name: "digitalData", missing: true });

  const none = await collect(win, on);
  assert.equal(none.pageId, first.pageId);
  assert.deepEqual([none.layers[0].from, none.layers[0].total, none.layers[0].entries.length], [2, 2, 0]);

  win.dataLayer.push({ event: "add_to_cart", value: 12 });
  win.digitalData = { page: { category: "shoes" } };
  const second = await collect(win, on);
  assert.deepEqual([second.layers[0].from, second.layers[0].total], [2, 3]);
  assert.deepEqual(second.layers[0].entries, [{ event: "add_to_cart", value: 12 }]);
  assert.deepEqual(second.layers[1], { name: "digitalData", kind: "object", value: { page: { category: "shoes" } } });

  // GTM trims a long data layer from the front: the last entry sent is found again.
  win.dataLayer.shift();
  win.dataLayer.push({ event: "purchase" });
  const trimmed = await collect(win, on);
  assert.deepEqual(trimmed.layers[0].entries, [{ event: "purchase" }]);
  assert.equal(trimmed.layers[0].gap, false);

  // A replaced array: what it holds now is listed again, flagged.
  win.dataLayer = [{ event: "fresh" }];
  const replaced = await collect(win, on);
  assert.deepEqual([replaced.layers[0].from, replaced.layers[0].total, replaced.layers[0].gap], [4, 5, true]);
});

test("values from the page are made safe: elements, functions, cycles, arguments, long strings", async () => {
  const el = { nodeType: 1, nodeName: "A", id: "buy", className: "btn primary" };
  const cyc = { name: "loop" };
  cyc.self = cyc;
  const args = (function () {
    return arguments;
  })("event", "purchase");
  const win = {
    location: { href: "https://x.example/" },
    dataLayer: [{ "gtm.element": el, cb: function done() {}, cyc, when: new Date(0), big: "x".repeat(5000), n: NaN }, args],
  };
  const r = await collect(win, {});
  const e = r.layers[0].entries[0];
  assert.equal(e["gtm.element"], "(element <a#buy.btn.primary>)");
  assert.equal(e.cb, "(function done)");
  assert.equal(e.cyc.self, "(circular)");
  assert.equal(e.when, "1970-01-01T00:00:00.000Z");
  assert.match(e.big, /^x{2000}… \(3000 more characters\)$/);
  assert.equal(e.n, "(NaN)");
  assert.deepEqual(r.layers[0].entries[1], ["event", "purchase"]);
});

test("SDK state and watches are read, with errors reported per watch", async () => {
  const calls = [];
  const win = {
    location: { href: "https://x.example/" },
    SalesforceInteractions: {
      getAnonymousId() {
        calls.push(this === win.SalesforceInteractions);
        return "abc123";
      },
      getConsents: () => Promise.resolve([{ purpose: "Tracking", status: "Opt In" }]),
      getSitemapResult: () => ({ currentPage: { source: { pageType: "product" } } }),
      sendEvent() {
        throw new Error("must not be called");
      },
    },
    _etmc: { org_id: "546", push() {} },
    utag: { data: { page_type: "pdp" } },
  };
  const r = await collect(win, {
    sdk: true,
    watches: ["utag.data.page_type", "SalesforceInteractions.getSitemapResult().currentPage.source.pageType", "missing.deep", "utag.data()"],
  });
  assert.deepEqual(r.sdk.SalesforceInteractions, {
    "getAnonymousId()": "abc123",
    "getConsents()": [{ purpose: "Tracking", status: "Opt In" }],
    "getSitemapResult()": { currentPage: { source: { pageType: "product" } } },
  });
  assert.deepEqual(calls, [true]);
  assert.equal(r.sdk.Evergage, null);
  assert.deepEqual(r.sdk._etmc, { org_id: "546" });
  assert.deepEqual(r.watches[0], { path: "utag.data.page_type", value: "pdp" });
  assert.equal(r.watches[1].value, "product");
  assert.match(r.watches[2].error, /missing is undefined/);
  assert.match(r.watches[3].error, /utag\.data is not a function/);
});

test("appendLayers builds one record per page load and tolerates repeats and gaps", () => {
  const read = (from, entries, gap) => ({ pageId: "abc12345", url: "https://x.example/", at: 1, layers: [{ name: "dataLayer", kind: "array", from, total: from + entries.length, entries, gap: !!gap }] });
  let out = P.appendLayers(null, read(0, [{ a: 1 }, { a: 2 }]));
  assert.equal(out.changed, true);
  assert.deepEqual(out.counts, { dataLayer: 2 });
  // The same read again (two events at once) adds nothing.
  out = P.appendLayers(out.record, read(0, [{ a: 1 }, { a: 2 }]));
  assert.equal(out.changed, false);
  out = P.appendLayers(out.record, read(2, [{ a: 3 }]));
  assert.deepEqual(out.record.layers.dataLayer.entries, [{ a: 1 }, { a: 2 }, { a: 3 }]);
  // Entries read while the record was missing are marked, so positions still line up.
  const late = P.appendLayers(null, read(2, [{ a: 3 }], true));
  assert.deepEqual(late.record.layers.dataLayer.entries, [P.NOT_CAPTURED, P.NOT_CAPTURED, { a: 3 }]);
  assert.deepEqual(late.record.layers.dataLayer.gaps, [2]);
  // The size limit keeps positions and drops content.
  const big = P.appendLayers(null, read(0, [{ t: "x".repeat(900000) }, { t: "y".repeat(900000) }, { small: 1 }]));
  assert.equal(big.record.layers.dataLayer.entries[1], P.NOT_STORED);
  assert.deepEqual(big.record.layers.dataLayer.entries[2], { small: 1 });
  assert.equal(big.record.truncated, true);
});

test("keys: snapshots are found by hash, page ids are checked, the oldest are pruned", () => {
  const h = P.hash("sdk\n{}");
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.notEqual(h, P.hash("sdk\n{ }"));
  assert.equal(P.snapHashOf(P.snapKey(1700000000000, h)), h);
  assert.equal(P.snapHashOf("__mcp_snap__zzz"), "");
  assert.equal(P.dlKey("../../etc"), "");
  assert.equal(P.dlKey(""), "");
  assert.ok(P.dlKey("m4x9k2aa7hq2ld01").startsWith(P.DL_PREFIX));
  assert.ok(P.isStateKey(P.shotKey(Date.now())) && !P.isStateKey("__mcp_settings__"));
  assert.ok(E.isStoredDetailKey(P.shotKey(1)) && E.isStoredDetailKey(P.snapKey(1, h)) && E.isStoredDetailKey(P.dlKey("m4x9k2aa7hq2ld01")));

  const shots = [3, 1, 2].map((n) => "__mcp_shot__00000000" + n + "_aaaaaa");
  const remove = P.pruneKeys(shots.concat(["example.com | x", P.snapKey(5, h), "__mcp_dl__0000000000000000a"]), { shot: 2, dl: 1, snap: 0 });
  assert.deepEqual(remove.sort(), ["__mcp_shot__000000001_aaaaaa", P.snapKey(5, h)].sort());
});

test("cookies: SDK cookies first, filtered by mode, and the expiry does not make a new snapshot", () => {
  const cookies = [
    { name: "session", value: "s1", domain: "x.example", path: "/", httpOnly: true, secure: true, session: true },
    { name: "_evga_ab12", value: "anon1", domain: ".x.example", path: "/", expirationDate: 1900000000.4 },
    { name: "_sfid_cd34", value: "{}", domain: ".x.example", path: "/", expirationDate: 1900000000 },
  ];
  const sdk = P.cookieRows(cookies, "sdk");
  assert.deepEqual(sdk.map((c) => c.name), ["_evga_ab12", "_sfid_cd34"]);
  assert.equal(sdk[0].expires, 1900000000400);
  const all = P.cookieRows(cookies, "all");
  assert.deepEqual(all.map((c) => c.name), ["_evga_ab12", "_sfid_cd34", "session"]);
  assert.equal(all[2].expires, null);
  const renewed = P.cookieRows([{ ...cookies[1], expirationDate: 1900009999 }], "sdk");
  assert.deepEqual(P.cookieIdentity(renewed), P.cookieIdentity([sdk[0]]));
});

test("a large snapshot is replaced by a note", () => {
  assert.deepEqual(P.capValue({ a: 1 }), { a: 1 });
  const capped = P.capValue({ a: "x".repeat(P.MAX_SNAP_CHARS) });
  assert.equal(capped.truncated, true);
  assert.equal(capped.preview.length, 20000);
});

test("events carry the page state summary; exports include it only when loaded, with cookie values masked", () => {
  const pageState = { at: 5, dl: { key: "__mcp_dl__x", counts: { dataLayer: 3 } }, shot: "__mcp_shot__x" };
  const raw = {
    "x.example | acme (ds: prod)": [{ "10-20": { url: "https://acme.evergage.com/api2/event/prod", payload: { action: "Home" }, datetime: 20, statusCode: 200, sdk: "evergage", pageState } }],
    __mcp_shot__x: { dataUrl: "data:image/jpeg;base64,AAAA" },
  };
  const { bySite, total } = E.normalizeEvents(raw);
  assert.equal(total, 1);
  const ev = bySite["x.example | acme (ds: prod)"][0];
  assert.deepEqual(ev.pageState, pageState);

  assert.equal(X.buildExportModel([ev], {}).events[0].pageState, undefined);
  const withState = Object.assign({}, ev, {
    pageStateData: { cookies: [{ name: "session", value: "secret" }], sdk: { SalesforceInteractions: { email: "a@b.co" } } },
  });
  const masked = X.buildExportModel([withState], {}).events[0].pageState;
  assert.equal(masked.cookies[0].value, "[masked]");
  assert.equal(masked.cookies[0].name, "session");
  assert.equal(masked.sdk.SalesforceInteractions.email, "[masked]");
  const open = X.buildExportModel([withState], { maskPersonalData: false }).events[0].pageState;
  assert.equal(open.cookies[0].value, "secret");
  assert.match(X.toMarkdown(X.buildExportModel([withState], {})), /Page state when it was sent/);
});

test("exports: a screenshot is embedded once, shared ones point to it, and Markdown leaves the image out", () => {
  const dataUrl = "data:image/jpeg;base64,AAAABBBB";
  const base = { site: "x.example | acme (ds: prod)", sdk: "evergage", action: "Home", statusCode: 200, payload: {}, url: "https://acme.evergage.com/api2/event/prod" };
  const shot = { takenAt: "2026-12-22T10:00:00.000Z", width: 1280, height: 800, msAfterRequest: 512, key: "__mcp_shot__k1", dataUrl };
  const events = [
    { ...base, ts: 1, pageStateData: { cookies: [{ name: "s", value: "v" }], screenshot: shot } },
    { ...base, ts: 2, pageStateData: { screenshot: { ...shot } } },
    { ...base, ts: 3, pageStateData: { screenshot: "No screenshot: the tab was in the background." } },
    { ...base, ts: 4, pageStateData: { screenshot: { ...shot, key: "__mcp_shot__k2", dataUrl: 'x" onerror="alert(1)' } } },
  ];
  const model = X.buildExportModel(events, {});
  const [a, b, c] = model.events.map((e) => e.pageState.screenshot);
  assert.equal(a.dataUrl, dataUrl);
  assert.equal(a.key, undefined);
  assert.equal(b.dataUrl, undefined);
  assert.equal(b.sameAsEvent, 1);
  assert.match(c, /background/);
  assert.equal(model.events[0].pageState.cookies[0].value, "[masked]");

  const html = X.toHtmlReport(model);
  assert.equal(html.split('<img class="shot"').length - 1, 1);
  assert.ok(html.includes('src="' + dataUrl + '"'));
  assert.ok(html.includes("the same one as event 1"));
  assert.ok(html.includes("1280 x 800, 512 ms after the request"));
  assert.ok(!html.includes('onerror="alert(1)"'));
  // The image appears once, as the img: not again inside the JSON.
  assert.equal(html.split(dataUrl).length - 1, 1);

  const md = X.toMarkdown(model);
  assert.ok(!md.includes("AAAABBBB"));
  assert.ok(md.includes('"width": 1280'));
});
