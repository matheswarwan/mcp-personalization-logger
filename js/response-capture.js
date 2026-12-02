// Runs in the page's own JavaScript world (manifest "world": "MAIN") at document_start.
// It only listens to DOM events the Salesforce SDKs dispatch: it never cancels them,
// changes them, or wraps a page API. What it reads goes to contentScript.js as JSON
// strings, because an object cannot cross into the extension's world.
//
// - Personalization: evergage:onEventResponse carries { response, actionEvent } for each
//   /api2/event/ call.
// - Data Cloud Web SDK: dataCloud:onBeforeEventSend carries { actionEvent, events } for each
//   /web/events/ call (the interaction before mapping, and the Data Cloud events built from
//   it, with the eventIds the request carries). The interactions:* events give the sitemap
//   match, the SDK config, identity and consent changes, and SDK errors.
(function () {
  "use strict";
  const FLAG = "__mcpLoggerResponseCapture";
  const MAX_TEXT = 4 * 1024 * 1024;
  const MAX_LOG = 40;

  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true });
  } catch (_) {
    return;
  }

  function send(name, data) {
    try {
      const text = JSON.stringify(data);
      if (text && text.length <= MAX_TEXT) document.dispatchEvent(new CustomEvent(name, { detail: text }));
    } catch (_) {
      // Never let the logger's errors reach the page.
    }
  }

  /** A JSON-safe copy, or null (functions, DOM nodes and cycles are dropped by the SDK's own data). */
  function copy(value) {
    try {
      const text = JSON.stringify(value);
      return text && text.length <= 200000 ? JSON.parse(text) : null;
    } catch (_) {
      return null;
    }
  }

  function on(name, fn) {
    document.addEventListener(name, function (e) {
      try {
        fn((e && e.detail) || {});
      } catch (_) {}
    });
  }

  /* ---------- Personalization responses ---------- */

  /** The response without template bundles (compiled template code, 20-50 KB each). */
  function slim(response) {
    const out = Object.assign({}, response);
    if (Array.isArray(response.compiledCampaignTemplates)) {
      out.compiledCampaignTemplates = response.compiledCampaignTemplates.map(function (t) {
        if (!t || typeof t !== "object" || typeof t.bundle !== "string") return t;
        const c = Object.assign({}, t);
        delete c.bundle;
        c.bundleSize = t.bundle.length;
        return c;
      });
    }
    return out;
  }

  on("evergage:onEventResponse", function (detail) {
    if (!detail.response || typeof detail.response !== "object" || !detail.actionEvent) return;
    // Copy now: the SDK and templates go on to use these objects.
    send("mcp-logger:event-response", { response: slim(detail.response), actionEvent: detail.actionEvent });
  });

  /* ---------- Data Cloud Web SDK context ---------- */

  const dc = { config: null, sitemap: null, status: {}, log: [], sent: false };

  function note(type, text, extra) {
    dc.log.push(Object.assign({ type: type, at: Date.now(), text: String(text).slice(0, 2000) }, extra || {}));
    if (dc.log.length > MAX_LOG) dc.log.splice(0, dc.log.length - MAX_LOG);
  }

  function errorInfo(detail) {
    const err = detail.error;
    return {
      message: String((err && err.message) || err || "Unknown error").slice(0, 4000),
      status: err && err.status != null ? err.status : null,
      statusText: err && err.statusText ? String(err.statusText) : "",
      context: detail.context ? String(detail.context) : "",
    };
  }

  on("interactions:onInit", function (detail) {
    dc.config = copy(detail.sdkConfig);
    note("init", "SDK initialised");
  });
  on("interactions:onInitSitemap", function (detail) {
    const config = detail.sitemapConfig || {};
    dc.sitemap = {
      pageTypes: (config.pageTypes || []).map(function (p) {
        return p && p.name ? String(p.name) : "";
      }).filter(Boolean),
      defaultPageType: config.pageTypeDefault && config.pageTypeDefault.name ? String(config.pageTypeDefault.name) : null,
      matched: null,
      listeners: [],
    };
    dc.status = {};
    note("sitemap", "Sitemap initialised with " + dc.sitemap.pageTypes.length + " page types");
  });
  on("interactions:onPageMatchStatusUpdated", function (detail) {
    // The SDK keeps appending; the last entry for each page type is its current status.
    (detail.matchStatus || []).forEach(function (s) {
      if (s && s.pageName) dc.status[String(s.pageName)] = String(s.status || "");
    });
  });
  on("interactions:onSettledSitemap", function (detail) {
    const result = detail.result || {};
    const page = result.currentPage || {};
    const matched = (page.source && page.source.pageType) || null;
    if (dc.sitemap) {
      dc.sitemap.matched = matched;
      dc.sitemap.listeners = ((result.matchedConfig && result.matchedConfig.listeners) || []).slice(0, 50).map(function (l) {
        return { bind: String((l && l.bind) || ""), selector: String((l && l.selector) || ""), selectorFound: !!(l && l.selectorFound) };
      });
    }
    note("settled", "Page matched: " + (matched || "none"));
  });
  on("interactions:onSetAnonymousId", function (detail) {
    const prev = detail.previousAnonymousId;
    const next = detail.newAnonymousId;
    note(
      "identity",
      prev && prev === next
        ? "Anonymous id " + next + " (kept from the cookie)"
        : "Anonymous id set to " + next + (prev ? " (was " + prev + ")" : " (new visitor or cleared cookie)")
    );
  });
  on("interactions:onResetAnonymousId", function () {
    note("identity", "Anonymous id reset");
  });
  on("interactions:onClearPersistedIdentities", function () {
    note("identity", "Persisted identities cleared");
  });
  on("interactions:onClearCookie", function () {
    note("identity", "SDK cookie cleared");
  });
  on("interactions:onConsentGrant", function (detail) {
    const c = (detail.grantedConsent && detail.grantedConsent.consent) || {};
    note("consent", "Consent granted: " + [c.provider, c.purpose, c.status].filter(Boolean).join(" · "));
  });
  on("interactions:onConsentRevoke", function (detail) {
    const c = (detail.revokedConsent && detail.revokedConsent.consent) || detail.consent || {};
    note("consent", "Consent revoked: " + ([c.provider, c.purpose, c.status].filter(Boolean).join(" · ") || "all"));
  });
  on("interactions:onShutDown", function () {
    note("shutdown", "SDK shut down");
  });
  on("interactions:onException", function (detail) {
    const info = errorInfo(detail);
    note("exception", info.message, { status: info.status, context: info.context });
    // A failed send (the SDK throws "Response was not OK: <body>" with the HTTP status) belongs
    // to the event already logged, so it is reported on its own. Other errors (sitemap code)
    // reach the next event through the log.
    const sendFailure = info.status != null || /Response was not OK|Unauthorized|authentication/i.test(info.message);
    if (dc.sent && sendFailure) send("mcp-logger:dc-exception", Object.assign({ at: Date.now(), pageUrl: location.href }, info));
  });

  on("dataCloud:onBeforeEventSend", function (detail) {
    const events = Array.isArray(detail.events) ? detail.events : [];
    const eventIds = events.map(function (e) {
      return e && e.eventId ? String(e.eventId) : "";
    }).filter(Boolean);
    if (!eventIds.length) return;
    dc.sent = true;
    const sitemap = dc.sitemap
      ? Object.assign({}, dc.sitemap, {
          status: Object.keys(dc.status).map(function (k) {
            return { pageName: k, status: dc.status[k] };
          }),
        })
      : null;
    send("mcp-logger:dc-context", {
      v: 1,
      at: Date.now(),
      pageUrl: location.href,
      eventIds: eventIds,
      events: events.slice(0, 200).map(function (e) {
        return {
          eventId: String((e && e.eventId) || ""),
          eventType: String((e && e.eventType) || ""),
          category: String((e && e.category) || ""),
          interactionName: String((e && e.interactionName) || ""),
        };
      }),
      actionEvent: copy(detail.actionEvent),
      suppressed: !!detail.suppressDataCloudSend,
      sitemap: sitemap,
      config: dc.config,
      log: dc.log.slice(),
    });
  });
})();
