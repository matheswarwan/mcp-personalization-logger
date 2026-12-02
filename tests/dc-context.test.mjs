import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const C = require("../js/dc-context.js");
const E = require("../js/events.js");

// What js/response-capture.js sends on dataCloud:onBeforeEventSend (made-up values).
const CONTEXT = {
  v: 1,
  at: 1764680000500,
  pageUrl: "https://shop.example.com/p/camera",
  eventIds: ["id-identity", "id-catalog"],
  events: [
    { eventId: "id-identity", eventType: "identity", category: "Profile", interactionName: "View Catalog Object" },
    { eventId: "id-catalog", eventType: "catalog", category: "Engagement", interactionName: "View Catalog Object" },
  ],
  actionEvent: {
    source: { pageType: "product", url: "https://shop.example.com/p/camera", channel: "Web" },
    user: { anonymousId: "abc123", attributes: { eventType: "identity" } },
    interaction: { name: "View Catalog Object", catalogObject: { type: "Product", id: "118835", attributes: { name: "Camera" } } },
  },
  suppressed: false,
  sitemap: {
    pageTypes: ["home", "product", "cart"],
    defaultPageType: "default",
    matched: "product",
    status: [{ pageName: "product", status: "matched" }],
    listeners: [
      { bind: "click", selector: ".tocart", selectorFound: true },
      { bind: "submit", selector: "form.newsletter", selectorFound: false },
    ],
  },
  config: { cookieDomain: null, dataCloud: { tenantSpecificEndpoint: "https://x.c360a.salesforce.com", authenticator: { appSourceId: "app-1" } } },
  log: [
    { type: "init", at: 1764680000000, text: "SDK initialised" },
    { type: "exception", at: 1764680000300, text: "getValue for Color failed on product", status: null, context: "Site-wide Javascript" },
  ],
};

const PAYLOAD = {
  events: [
    { eventId: "id-identity", eventType: "identity", category: "Profile" },
    { eventId: "id-catalog", eventType: "catalog", category: "Engagement" },
  ],
};

test("context keys use the internal prefix and are left out of event lists", () => {
  const key = C.storageKey("shop.example.com | Data Cloud (app: app-1)", "1-2");
  assert.ok(C.isContextKey(key));
  assert.ok(E.isStoredDetailKey(key));
  assert.ok(E.isStoredDetailKey("__mcp_resp__x::1"));
  assert.ok(!E.isStoredDetailKey("shop.example.com | Data Cloud (app: app-1)"));
  assert.equal(E.normalizeEvents({ [key]: { context: CONTEXT } }).total, 0);
});

test("parseContext keeps the expected shape and rejects anything else", () => {
  const ctx = C.parseContext(JSON.stringify(CONTEXT));
  assert.deepEqual(ctx.eventIds, ["id-identity", "id-catalog"]);
  assert.equal(ctx.events.length, 2);
  assert.equal(ctx.sitemap.matched, "product");
  assert.equal(ctx.sitemap.listeners[1].selectorFound, false);
  assert.equal(ctx.log.length, 2);
  assert.deepEqual(ctx.exceptions, []);
  assert.equal(C.parseContext("nope"), null);
  assert.equal(C.parseContext(JSON.stringify({ eventIds: [] })), null);
  assert.equal(C.parseContext(JSON.stringify({ eventIds: [1, null] })), null);
  assert.equal(C.parseContext("x".repeat(C.MAX_TEXT + 1)), null);
  // Missing parts become null, not errors.
  const bare = C.parseContext(JSON.stringify({ eventIds: ["a"], sitemap: "x", log: "y" }));
  assert.equal(bare.sitemap, null);
  assert.deepEqual(bare.log, []);
  assert.equal(bare.actionEvent, null);
});

test("matches: a shared eventId between the logged request and the context", () => {
  const ctx = C.parseContext(JSON.stringify(CONTEXT));
  assert.equal(C.matches(PAYLOAD, ctx), true);
  assert.equal(C.matches({ events: [{ eventId: "other" }] }, ctx), false);
  assert.equal(C.matches({}, ctx), false);
  assert.equal(C.matches(PAYLOAD, null), false);
  assert.deepEqual(C.eventIds(PAYLOAD), ["id-identity", "id-catalog"]);
});

test("parseException reads a failed send", () => {
  const e = C.parseException(JSON.stringify({ message: "Response was not OK: bad", status: 400, context: "", at: 5 }));
  assert.equal(e.status, 400);
  assert.equal(e.message, "Response was not OK: bad");
  assert.equal(C.parseException(JSON.stringify({ status: 400 })), null);
  assert.equal(C.parseException(JSON.stringify({ message: "x", status: "abc" })).status, null);
});

test("errors and summary: log errors before the send, reported failures after it", () => {
  let ctx = C.parseContext(JSON.stringify(CONTEXT));
  let s = C.summarize(ctx);
  assert.deepEqual(s, { interaction: "View Catalog Object", pageType: "product", errors: 1, sendFailed: false, suppressed: false });
  ctx = C.withException(ctx, { at: 6, message: "Response was not OK: bad", status: 400 });
  const errs = C.errors(ctx);
  assert.equal(errs.length, 2);
  assert.equal(errs[0].after, false);
  assert.equal(errs[1].after, true);
  s = C.summarize(ctx);
  assert.equal(s.errors, 2);
  assert.equal(s.sendFailed, true);
  // Capped.
  for (let i = 0; i < 30; i++) ctx = C.withException(ctx, { at: i, message: "m" + i });
  assert.equal(ctx.exceptions.length, 20);
});

test("page type falls back to the sitemap match", () => {
  const ctx = C.parseContext(JSON.stringify({ ...CONTEXT, actionEvent: { interaction: { name: "MetadataUpdate" } } }));
  assert.equal(C.pageType(ctx), "product");
  assert.equal(C.interactionName(ctx), "MetadataUpdate");
});

test("normalizeEvents carries the context summary on each event of a batch", () => {
  const ctx = C.parseContext(JSON.stringify(CONTEXT));
  const raw = {
    "shop.example.com | Data Cloud (app: app-1)": [
      {
        "1764680000500-1764680000600": {
          url: "https://x.c360a.salesforce.com/web/events/app-1",
          payload: PAYLOAD,
          datetime: 1764680000600,
          statusCode: 204,
          sdk: "data-cloud",
          dcContext: { key: "k", ...C.summarize(ctx) },
        },
      },
    ],
  };
  const list = E.normalizeEvents(raw).bySite["shop.example.com | Data Cloud (app: app-1)"];
  assert.equal(list.length, 2);
  assert.ok(list.every((e) => e.dcContext && e.dcContext.errors === 1));
});
