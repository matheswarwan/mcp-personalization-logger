/*
 * Personalization event responses (what /api2/event/ returns: campaigns, recommendations,
 * resolved user). js/response-capture.js reads them in the page from the SDK's
 * evergage:onEventResponse DOM event; the background matches each one to the event
 * webRequest logged and stores it under its own key. Shared by the service worker,
 * the Event Explorer and the Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.McpResponses = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  /** Stored responses: "__mcp_resp__<site key>::<entry key>". The __mcp_ prefix keeps them out of event lists. */
  const KEY_PREFIX = "__mcp_resp__";
  /** Largest message accepted from a page, in characters. */
  const MAX_TEXT = 4 * 1024 * 1024;

  function storageKey(site, entryKey) {
    return KEY_PREFIX + site + "::" + entryKey;
  }

  function isResponseKey(key) {
    return String(key).indexOf(KEY_PREFIX) === 0;
  }

  function isObject(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }

  /**
   * The page's message ({ response, actionEvent } as JSON), or null. The page can send
   * anything here, so only the shape is trusted, and only after these checks.
   */
  function parseMessage(text) {
    if (typeof text !== "string" || !text || text.length > MAX_TEXT) return null;
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      return null;
    }
    if (!isObject(data) || !isObject(data.response) || !isObject(data.actionEvent)) return null;
    const r = data.response;
    if (r.campaignResponses != null && !Array.isArray(r.campaignResponses)) return null;
    if (r.compiledCampaignTemplates != null && !Array.isArray(r.compiledCampaignTemplates)) return null;
    return { response: r, actionEvent: data.actionEvent, size: text.length };
  }

  /** Fields that identify one sent event when the full JSON differs (another listener changed it). */
  function fingerprint(payload) {
    if (!isObject(payload)) return "";
    const source = isObject(payload.source) ? payload.source : {};
    const user = isObject(payload.user) ? payload.user : {};
    const parts = [
      payload.action || "",
      (isObject(payload.interaction) && payload.interaction.name) || "",
      source.time || "",
      source.url || "",
      user.anonId || user.id || "",
    ];
    return parts.join("|");
  }

  /**
   * How well a logged payload matches the event a response came back for: 2 the same
   * JSON (the SDK sends JSON.stringify(actionEvent) and does not change it afterwards),
   * 1 the same fingerprint, 0 no match.
   */
  function matchScore(payload, actionEvent, payloadJson) {
    let a = payloadJson;
    try {
      if (a == null) a = JSON.stringify(payload);
      if (a === JSON.stringify(actionEvent)) return 2;
    } catch (_) {}
    const f = fingerprint(payload);
    return f && f !== "||||" && f === fingerprint(actionEvent) ? 1 : 0;
  }

  /** The response as stored: template bundles (compiled code, 20-50 KB each) replaced by their size. */
  function slimResponse(response) {
    const out = { ...response };
    if (Array.isArray(response.compiledCampaignTemplates)) {
      out.compiledCampaignTemplates = response.compiledCampaignTemplates.map((t) => {
        if (!isObject(t)) return t;
        const copy = { ...t };
        if (typeof t.bundle === "string") {
          delete copy.bundle;
          copy.bundleSize = t.bundle.length;
        }
        return copy;
      });
    }
    return out;
  }

  /** A catalog attribute: Personalization sends most as { value, metadata }. */
  function unwrap(v) {
    if (isObject(v) && "value" in v) return v.value;
    return v;
  }

  function text(v) {
    const u = unwrap(v);
    return u == null || typeof u === "object" ? "" : String(u);
  }

  function safeUrl(v) {
    const s = text(v);
    return /^https?:\/\//i.test(s) ? s : "";
  }

  /** Recommendation settings: objects with itemType and maxResults (recs.config, categoryRecConfig, ...). */
  function recConfigs(payload) {
    const out = [];
    const visit = (value, path, depth) => {
      if (!isObject(value) || depth > 2) return;
      if ("itemType" in value && "maxResults" in value) {
        const recipe = isObject(value.recipe) ? value.recipe : null;
        out.push({
          path,
          itemType: text(value.itemType),
          maxResults: value.maxResults == null ? null : Number(value.maxResults),
          recipeId: recipe ? text(recipe.id) : text(value.recipeId),
          recipeLabel: recipe ? text(recipe.label) : "",
        });
        return;
      }
      Object.keys(value).forEach((k) => visit(value[k], path ? path + "." + k : k, depth + 1));
    };
    visit(payload, "", 0);
    // Templates often carry settings for options the campaign does not use: show the ones with a recipe.
    const withRecipe = out.filter((c) => c.recipeId || c.recipeLabel);
    return withRecipe.length ? withRecipe : out;
  }

  function itemOf(raw) {
    const pricing = isObject(raw.pricing) ? { ...raw.pricing } : {};
    // Sites send special: "$0.00" (or 0) when an item is not on sale.
    if (!/[1-9]/.test(text(pricing.special))) pricing.special = "";
    if (!pricing.special && text(pricing.regular)) {
      pricing.special = text(pricing.regular);
      pricing.regular = "";
    }
    const price = unwrap(raw.price);
    const currency = text(raw.currency);
    const inventory = unwrap(raw.inventoryCount);
    const inStock = unwrap(raw.isInStock);
    return {
      id: text(raw.id) || text(raw._id),
      name: text(raw.name) || text(raw.title) || text(raw.label),
      url: safeUrl(raw.url),
      imageUrl: safeUrl(raw.imageUrl) || safeUrl(raw.smallImageUrl) || safeUrl(raw.displayImageUrl),
      price:
        text(pricing.special) ||
        (typeof price === "number" ? price.toFixed(2) + (currency ? " " + currency : "") : text(price)),
      regularPrice: text(pricing.special) ? text(pricing.regular) : "",
      stock:
        typeof inventory === "number"
          ? String(inventory)
          : typeof inStock === "boolean"
            ? inStock
              ? "In stock"
              : "Out of stock"
            : "",
      note: text(raw.promoText) || text(raw.promotionalText),
    };
  }

  /** Recommended items in a campaign payload: arrays of objects with an id, such as products or recs. */
  function recItems(payload) {
    const lists = [];
    Object.keys(payload || {}).forEach((key) => {
      const v = payload[key];
      if (!Array.isArray(v) || !v.length) return;
      const objects = v.filter((x) => isObject(x) && (x.id != null || x._id != null));
      if (objects.length !== v.length) return;
      lists.push({ key, items: objects.map(itemOf) });
    });
    return lists;
  }

  /** One card per campaign response. */
  function campaigns(response) {
    const list = Array.isArray(response && response.campaignResponses) ? response.campaignResponses : [];
    return list.filter(isObject).map((c) => {
      const payload = isObject(c.payload) ? c.payload : {};
      return {
        campaignId: text(c.campaignId),
        campaignName: text(c.campaignName) || text(c.campaignId) || "Campaign",
        campaignType: text(c.campaignType),
        experienceId: text(c.experienceId),
        experienceName: text(c.experienceName),
        userGroup: text(c.userGroup),
        state: text(c.state),
        type: text(c.type),
        templateNames: Array.isArray(c.templateNames) ? c.templateNames.map(text).filter(Boolean) : [],
        contentZone: text(payload.contentZone),
        hasJavascript: !!c.campaignJavascriptContent,
        recConfigs: recConfigs(payload),
        recLists: recItems(payload),
      };
    });
  }

  /** Content zones the event asked for, the ones a campaign filled, and the ones left empty. */
  function zones(payload, response) {
    const source = isObject(payload) && isObject(payload.source) ? payload.source : {};
    const requested = (Array.isArray(source.contentZones) ? source.contentZones : [])
      .map((z) => (typeof z === "string" ? z : isObject(z) ? text(z.name) : ""))
      .filter(Boolean);
    const filled = [];
    campaigns(response).forEach((c) => {
      if (c.contentZone && filled.indexOf(c.contentZone) < 0) filled.push(c.contentZone);
    });
    return {
      requested,
      filled,
      empty: requested.filter((z) => filled.indexOf(z) < 0),
      // Zones a campaign filled without the event naming them (global or page-wide zones).
      unrequested: filled.filter((z) => requested.indexOf(z) < 0),
    };
  }

  /** The anonymous id the event was sent with, to tell whether the server resolved someone else. */
  function sentUserId(payload) {
    if (!isObject(payload)) return "";
    const user = isObject(payload.user) ? payload.user : {};
    return text(user.anonId) || text(user.id) || text(payload.anonymousId);
  }

  /** What the event row and list keep: small, so lists stay fast. */
  function summarize(response, payload, size) {
    const list = campaigns(response);
    const errorCode = response && response.errorCode != null ? response.errorCode : null;
    const resolved = text(response && response.resolvedUserId);
    const sent = sentUserId(payload);
    return {
      errorCode,
      campaignCount: list.length,
      campaigns: list.slice(0, 20).map((c) => ({
        name: c.campaignName,
        experience: c.experienceName,
        zone: c.contentZone,
        userGroup: c.userGroup,
      })),
      resolvedUserId: resolved,
      userChanged: !!(resolved && sent && resolved !== sent),
      size: size || 0,
    };
  }

  function isError(summary) {
    return !!summary && summary.errorCode != null && Number(summary.errorCode) !== 0;
  }

  return {
    KEY_PREFIX,
    MAX_TEXT,
    storageKey,
    isResponseKey,
    parseMessage,
    fingerprint,
    matchScore,
    slimResponse,
    unwrap,
    recConfigs,
    recItems,
    campaigns,
    zones,
    sentUserId,
    summarize,
    isError,
  };
});
