import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const R = require("../js/responses.js");
const E = require("../js/events.js");

// The shape /api2/event/ returns (made-up values).
const EVENT = {
  action: "Home - View",
  user: { anonId: "aaaa1111bbbb2222" },
  source: {
    url: "https://shop.example.com/en/",
    time: 1764680000000,
    contentZones: ["global_popup", "Hero Container", "Recommendation Carousel", "Minicart Container"],
  },
  flags: { pageView: true },
};

const RESPONSE = {
  id: "resp-1",
  errorCode: 0,
  resolvedUserId: "aaaa1111bbbb2222",
  campaignResponses: [
    {
      type: "ng",
      campaignId: "C1",
      campaignName: "Reco carousel",
      campaignType: "Web",
      experienceId: "X1",
      experienceName: "English",
      state: "Published",
      campaignJavascriptContent: null,
      userGroup: "Default",
      templateNames: ["Product Recommendation Carousel"],
      payload: {
        contentZone: "Recommendation Carousel",
        recs: {
          config: {
            itemType: "Product",
            maxResults: 12,
            recipe: { id: "r1", label: "Home recs" },
            recipeId: null,
          },
        },
        products: [
          {
            id: "911002",
            name: { value: "Sofa bed", metadata: null },
            price: { value: 699.99 },
            currency: { value: "CAD" },
            url: { value: "https://shop.example.com/sofa-bed" },
            imageUrl: '{"value": "not an object"}',
            displayImageUrl: "https://shop.example.com/sofa.jpg",
            pricing: { regular: "$1,299.99", special: "$699.99" },
            inventoryCount: { value: 1 },
            promoText: "$600.00 DISCOUNT",
          },
          { id: "2", name: "Chair", url: "javascript:alert(1)", price: 10 },
          { id: "3", name: "Fridge", pricing: { regular: "$899.99", special: "$0.00" } },
        ],
      },
    },
    {
      type: "ng",
      campaignId: "C2",
      campaignName: "Hero",
      experienceId: "X2",
      experienceName: "EN",
      userGroup: "Control",
      templateNames: ["Hero Banner"],
      campaignJavascriptContent: "console.log(1)",
      payload: {
        contentZone: "Hero Container",
        categoryRecConfig: { itemType: "Category", maxResults: 3, recipe: { id: "r2", label: "Categories" } },
        recs: [{ id: "104", name: "Sofas", url: "https://shop.example.com/sofas" }],
      },
    },
    { campaignName: "Popup", campaignId: "C3", payload: { contentZone: "global_popup" } },
  ],
  compiledCampaignTemplates: [{ id: "t1", name: null, bundle: "x".repeat(5000) }],
};

test("storage keys use the internal prefix, so event lists skip them", () => {
  const key = R.storageKey("shop.example.com | org (ds: prod)", "1-2");
  assert.ok(R.isResponseKey(key));
  assert.equal(key.indexOf("__mcp_"), 0);
  assert.ok(!R.isResponseKey("shop.example.com | org (ds: prod)"));
  const { total } = E.normalizeEvents({ [key]: { response: RESPONSE } });
  assert.equal(total, 0);
});

test("parseMessage accepts the page's JSON and rejects anything else", () => {
  const ok = R.parseMessage(JSON.stringify({ response: RESPONSE, actionEvent: EVENT }));
  assert.equal(ok.response.id, "resp-1");
  assert.equal(ok.actionEvent.action, "Home - View");
  assert.ok(ok.size > 0);
  assert.equal(R.parseMessage("not json"), null);
  assert.equal(R.parseMessage(JSON.stringify({ response: RESPONSE })), null);
  assert.equal(R.parseMessage(JSON.stringify({ response: [], actionEvent: EVENT })), null);
  assert.equal(R.parseMessage(JSON.stringify({ response: { campaignResponses: "x" }, actionEvent: EVENT })), null);
  assert.equal(R.parseMessage(42), null);
  assert.equal(R.parseMessage("x".repeat(R.MAX_TEXT + 1)), null);
});

test("matchScore: same JSON, then fingerprint, then no match", () => {
  const logged = JSON.parse(JSON.stringify(EVENT));
  assert.equal(R.matchScore(logged, EVENT), 2);
  assert.equal(R.matchScore(logged, EVENT, JSON.stringify(logged)), 2);
  const changed = { ...EVENT, extra: true };
  assert.equal(R.matchScore(logged, changed), 1);
  const other = { ...EVENT, source: { ...EVENT.source, time: 1 } };
  assert.equal(R.matchScore(logged, other), 0);
  // Nothing to compare: never a match.
  assert.equal(R.matchScore({}, { extra: 1 }), 0);
});

test("slimResponse drops template code and keeps its size", () => {
  const slim = R.slimResponse(RESPONSE);
  assert.equal(slim.compiledCampaignTemplates[0].bundle, undefined);
  assert.equal(slim.compiledCampaignTemplates[0].bundleSize, 5000);
  assert.equal(slim.compiledCampaignTemplates[0].id, "t1");
  // The original is untouched.
  assert.equal(RESPONSE.compiledCampaignTemplates[0].bundle.length, 5000);
  assert.equal(slim.campaignResponses, RESPONSE.campaignResponses);
});

test("campaigns: names, groups, zones, recipes and recommended items", () => {
  const list = R.campaigns(RESPONSE);
  assert.equal(list.length, 3);
  const [reco, hero, popup] = list;
  assert.equal(reco.campaignName, "Reco carousel");
  assert.equal(reco.contentZone, "Recommendation Carousel");
  assert.deepEqual(reco.recConfigs, [
    { path: "recs.config", itemType: "Product", maxResults: 12, recipeId: "r1", recipeLabel: "Home recs" },
  ]);
  assert.equal(reco.recLists.length, 1);
  assert.equal(reco.recLists[0].key, "products");
  const [sofa, chair] = reco.recLists[0].items;
  assert.equal(sofa.name, "Sofa bed");
  assert.equal(sofa.url, "https://shop.example.com/sofa-bed");
  assert.equal(sofa.imageUrl, "https://shop.example.com/sofa.jpg");
  assert.equal(sofa.price, "$699.99");
  assert.equal(sofa.regularPrice, "$1,299.99");
  assert.equal(sofa.stock, "1");
  assert.equal(sofa.note, "$600.00 DISCOUNT");
  // Only http(s) links are kept.
  assert.equal(chair.url, "");
  assert.equal(chair.price, "10.00");
  // Not on sale: the regular price, not "$0.00".
  const fridge = reco.recLists[0].items[2];
  assert.equal(fridge.price, "$899.99");
  assert.equal(fridge.regularPrice, "");

  assert.equal(hero.userGroup, "Control");
  assert.equal(hero.hasJavascript, true);
  assert.equal(hero.recConfigs[0].path, "categoryRecConfig");
  assert.equal(hero.recLists[0].key, "recs");
  assert.equal(hero.recLists[0].items[0].name, "Sofas");

  assert.equal(popup.recLists.length, 0);
  assert.equal(popup.templateNames.length, 0);
});

test("zones: requested, filled and empty", () => {
  const z = R.zones(EVENT, RESPONSE);
  assert.deepEqual(z.filled, ["Recommendation Carousel", "Hero Container", "global_popup"]);
  assert.deepEqual(z.empty, ["Minicart Container"]);
  assert.deepEqual(z.unrequested, []);
  const none = R.zones({}, RESPONSE);
  assert.deepEqual(none.requested, []);
  assert.deepEqual(none.unrequested, ["Recommendation Carousel", "Hero Container", "global_popup"]);
});

test("summarize: counts, error code and a resolved user that differs", () => {
  const s = R.summarize(RESPONSE, EVENT, 1234);
  assert.equal(s.campaignCount, 3);
  assert.equal(s.errorCode, 0);
  assert.equal(s.userChanged, false);
  assert.equal(s.size, 1234);
  assert.deepEqual(s.campaigns[1], { name: "Hero", experience: "EN", zone: "Hero Container", userGroup: "Control" });
  assert.equal(R.isError(s), false);

  const merged = R.summarize({ ...RESPONSE, resolvedUserId: "known-user" }, EVENT);
  assert.equal(merged.userChanged, true);
  assert.equal(R.isError(R.summarize({ errorCode: 5 }, EVENT)), true);
  assert.equal(R.summarize({}, EVENT).campaignCount, 0);
});

test("normalizeEvents carries the response summary on Personalization events", () => {
  const summary = R.summarize(RESPONSE, EVENT);
  const raw = {
    "shop.example.com | org (ds: prod)": [
      {
        "1764680000000-1764680000100": {
          url: "https://org.us-7.evergage.com/api2/event/prod?event=x",
          payload: EVENT,
          datetime: 1764680000100,
          eventTime: 1764680000000,
          statusCode: 200,
          sdk: "evergage",
          response: summary,
        },
      },
    ],
  };
  const { bySite } = E.normalizeEvents(raw);
  const ev = bySite["shop.example.com | org (ds: prod)"][0];
  assert.equal(ev.response.campaignCount, 3);
});
