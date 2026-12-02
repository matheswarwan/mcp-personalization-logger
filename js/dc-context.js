/*
 * Data Cloud Web SDK context for a logged /web/events/ request: the interaction before the
 * SDK mapped it, the sitemap match (page type, listeners), the SDK config, identity and
 * consent changes, and SDK errors. js/response-capture.js reads it in the page; the
 * background matches it to the request by eventId and stores it under its own key.
 * Shared by the service worker, the Event Explorer, the popup and the Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.McpDcContext = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  /** "__mcp_ctx__<site key>::<entry key>". The __mcp_ prefix keeps it out of event lists. */
  const KEY_PREFIX = "__mcp_ctx__";
  const MAX_TEXT = 4 * 1024 * 1024;
  const MAX_EXCEPTIONS = 20;

  function storageKey(site, entryKey) {
    return KEY_PREFIX + site + "::" + entryKey;
  }

  function isContextKey(key) {
    return String(key).indexOf(KEY_PREFIX) === 0;
  }

  function isObject(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }

  function str(v, max) {
    return v == null ? "" : String(v).slice(0, max || 2000);
  }

  function parseJson(text) {
    if (typeof text !== "string" || !text || text.length > MAX_TEXT) return null;
    try {
      const data = JSON.parse(text);
      return isObject(data) ? data : null;
    } catch (_) {
      return null;
    }
  }

  /** The page's context message, or null. The page can send anything, so the shape is checked. */
  function parseContext(text) {
    const d = parseJson(text);
    if (!d || !Array.isArray(d.eventIds)) return null;
    const eventIds = d.eventIds.filter((id) => typeof id === "string" && id).slice(0, 200);
    if (!eventIds.length) return null;
    const s = isObject(d.sitemap) ? d.sitemap : null;
    return {
      at: Number(d.at) || Date.now(),
      pageUrl: str(d.pageUrl),
      eventIds,
      events: mappedEvents({ events: Array.isArray(d.events) ? d.events.slice(0, 200) : [] }),
      actionEvent: isObject(d.actionEvent) ? d.actionEvent : null,
      suppressed: !!d.suppressed,
      sitemap: s
        ? {
            pageTypes: (Array.isArray(s.pageTypes) ? s.pageTypes : []).map((x) => str(x, 200)).filter(Boolean),
            defaultPageType: s.defaultPageType ? str(s.defaultPageType, 200) : null,
            matched: s.matched ? str(s.matched, 200) : null,
            status: (Array.isArray(s.status) ? s.status : [])
              .filter(isObject)
              .map((x) => ({ pageName: str(x.pageName, 200), status: str(x.status, 40) })),
            listeners: (Array.isArray(s.listeners) ? s.listeners : [])
              .filter(isObject)
              .slice(0, 50)
              .map((l) => ({ bind: str(l.bind, 60), selector: str(l.selector, 500), selectorFound: !!l.selectorFound })),
          }
        : null,
      config: isObject(d.config) ? d.config : null,
      log: (Array.isArray(d.log) ? d.log : [])
        .filter(isObject)
        .slice(-40)
        .map((l) => ({
          type: str(l.type, 40),
          at: Number(l.at) || 0,
          text: str(l.text),
          status: l.status != null ? l.status : null,
          context: str(l.context, 200),
        })),
      exceptions: [],
    };
  }

  /** An SDK error the page reported after a send (a failed request), or null. */
  function parseException(text) {
    const d = parseJson(text);
    if (!d || typeof d.message !== "string") return null;
    return {
      at: Number(d.at) || Date.now(),
      message: str(d.message, 4000),
      status: d.status != null && Number.isFinite(Number(d.status)) ? Number(d.status) : null,
      statusText: str(d.statusText, 200),
      context: str(d.context, 200),
      pageUrl: str(d.pageUrl),
    };
  }

  /** eventIds in a logged Data Cloud request payload ({ events: [{ eventId }] }). */
  function eventIds(payload) {
    const events = isObject(payload) && Array.isArray(payload.events) ? payload.events : [];
    return events.map((e) => (isObject(e) && e.eventId ? String(e.eventId) : "")).filter(Boolean);
  }

  /** True when the context belongs to the logged request: they share an eventId. */
  function matches(payload, context) {
    const ids = eventIds(payload);
    return !!context && ids.some((id) => context.eventIds.indexOf(id) > -1);
  }

  function withException(context, exception) {
    const list = (context.exceptions || []).concat([exception]);
    return Object.assign({}, context, { exceptions: list.slice(-MAX_EXCEPTIONS) });
  }

  /** Errors in the page log up to the send, plus errors reported after it. */
  function errors(context) {
    const before = (context.log || [])
      .filter((l) => l.type === "exception")
      .map((l) => ({ at: l.at, message: l.text, status: l.status, context: l.context, after: false }));
    const after = (context.exceptions || []).map((e) => Object.assign({}, e, { after: true }));
    return before.concat(after);
  }

  function interactionName(context) {
    const a = context && context.actionEvent;
    return (a && isObject(a.interaction) && str(a.interaction.name, 200)) || "";
  }

  function pageType(context) {
    const a = context && context.actionEvent;
    return (a && isObject(a.source) && str(a.source.pageType, 200)) || (context && context.sitemap && context.sitemap.matched) || "";
  }

  /** What the event entry keeps: small, so lists stay fast. */
  function summarize(context) {
    return {
      interaction: interactionName(context),
      pageType: pageType(context),
      errors: errors(context).length,
      sendFailed: (context.exceptions || []).length > 0,
      suppressed: !!context.suppressed,
    };
  }

  /** The batch's events as rows: eventType, category, interactionName, eventId. */
  function mappedEvents(payload) {
    const events = isObject(payload) && Array.isArray(payload.events) ? payload.events : [];
    return events.filter(isObject).map((e) => ({
      eventId: str(e.eventId, 100),
      eventType: str(e.eventType, 200),
      category: str(e.category, 100),
      interactionName: str(e.interactionName, 200),
    }));
  }

  return {
    KEY_PREFIX,
    MAX_TEXT,
    storageKey,
    isContextKey,
    parseContext,
    parseException,
    eventIds,
    matches,
    withException,
    errors,
    interactionName,
    pageType,
    summarize,
    mappedEvents,
  };
});
