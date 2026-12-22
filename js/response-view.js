/*
 * The second tab of the event details, shared by the Event Explorer and the popup:
 * - Personalization: Response (result, resolved user, content zones, one card per campaign
 *   with its recommendations, raw JSON).
 * - Data Cloud: Context (the interaction before mapping, the events it became, the sitemap
 *   match and listeners, SDK errors, the SDK's log on the page, the SDK config).
 * Also the row badges. Needs McpResponses, McpDcContext, McpEvents, JSONViewer and moment.
 * Styles: css/response-view.css.
 */
(function (root) {
  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function plural(n, word) {
    return n + " " + word + (n === 1 ? "" : "s");
  }

  function formatKb(chars) {
    return (chars / 1024).toFixed(chars < 10240 ? 1 : 0) + " KB";
  }

  /** Events with a second tab: Personalization (Response) and Data Cloud (Context). */
  function hasExtra(event) {
    return event.sdk === "evergage" || event.sdk === "data-cloud";
  }

  /**
   * Row badge: campaigns the response served or its error code (Personalization), SDK
   * errors or a failed send (Data Cloud); "" when there is nothing to say.
   */
  function badge(event) {
    if (event.sdk === "data-cloud") {
      const c = event.dcContext;
      if (!c) return "";
      if (c.sendFailed) return '<span class="badge badge-err rv-badge" title="The SDK reported that this send failed">send failed</span>';
      if (c.errors) {
        return `<span class="badge badge-warn rv-badge" title="SDK errors on the page up to this event">${escapeHtml(plural(c.errors, "SDK error"))}</span>`;
      }
      return "";
    }
    const r = event.response;
    if (!r) return "";
    if (McpResponses.isError(r)) {
      return `<span class="badge badge-err rv-badge" title="The response has errorCode ${escapeHtml(r.errorCode)}">error ${escapeHtml(r.errorCode)}</span>`;
    }
    if (!r.campaignCount) return "";
    const names = (r.campaigns || []).map((c) => c.name).join("\n");
    return `<span class="badge badge-accent rv-badge" title="${escapeHtml(names)}">${escapeHtml(plural(r.campaignCount, "campaign"))}</span>`;
  }

  /** Events with a Page state tab: captured while page state capture was on (js/page-state.js). */
  function hasState(event) {
    return !!(event && event.pageState && typeof event.pageState === "object");
  }

  function hasTabs(event) {
    return hasExtra(event) || hasState(event);
  }

  /** The tab to show for an event when the user last chose `wanted`: "payload", "extra" or "state". */
  function tabFor(event, wanted) {
    if (wanted === "state" && hasState(event)) return "state";
    if (wanted === "extra" && hasExtra(event)) return "extra";
    return "payload";
  }

  /** Tab buttons (data-detail-tab="payload" | "extra" | "state"), only the ones the event has. */
  function tabsHtml(event, wanted) {
    const active = tabFor(event, wanted);
    let label = "Response";
    let count = "";
    let cls = "";
    if (event.sdk === "data-cloud") {
      label = "Context";
      const c = event.dcContext;
      if (c && (c.sendFailed || c.errors)) {
        count = c.sendFailed ? "!" : String(c.errors);
        cls = " rv-tab-count-warn";
      }
    } else {
      const r = event.response;
      count = r ? (McpResponses.isError(r) ? "!" : String(r.campaignCount)) : "";
    }
    const tab = (key, text, extra) =>
      `<button type="button" role="tab" data-detail-tab="${key}" aria-selected="${active === key}" aria-pressed="${active === key}">${text}${extra}</button>`;
    return (
      '<div class="seg rv-tabs" role="tablist" aria-label="Event details">' +
      tab("payload", "Payload", "") +
      (hasExtra(event) ? tab("extra", label, count ? ` <span class="rv-tab-count${cls}">${escapeHtml(count)}</span>` : "") : "") +
      (hasState(event) ? tab("state", "Page state", "") : "") +
      "</div>"
    );
  }

  async function readKey(key) {
    if (!key) return null;
    try {
      return (await chrome.storage.local.get(key))[key] || null;
    } catch (_) {
      return null;
    }
  }

  /** The stored response record ({ response, receivedAt, ... }) for an event, or null. */
  async function load(event) {
    const stored = await readKey(event.response && event.response.key);
    return stored && stored.response ? stored : null;
  }

  /** What the second tab shows, for Copy JSON and Download: { data, kind } or null. */
  async function loadExtra(event) {
    if (event.sdk === "data-cloud") {
      const stored = await readKey(event.dcContext && event.dcContext.key);
      return stored && stored.context ? { data: stored.context, kind: "context" } : null;
    }
    const stored = await load(event);
    return stored ? { data: stored.response, kind: "response" } : null;
  }

  let renderId = 0;

  /**
   * Shows the event's second tab in mount. Resolves to the data shown, or null when there
   * is none (or a newer render replaced this one).
   */
  async function render(mount, event) {
    if (event.sdk === "data-cloud") return renderContext(mount, event);
    const id = ++renderId;
    if (!event.response || !event.response.key) {
      mount.innerHTML = noResponseNote(event);
      return null;
    }
    mount.innerHTML = '<p class="rv-note">Loading the response...</p>';
    const stored = await load(event);
    if (id !== renderId || !mount.isConnected) return null;
    if (!stored) {
      mount.innerHTML = '<p class="rv-note">The response summary is saved, but the full response is no longer in storage.</p>';
      return null;
    }
    const response = stored.response;
    mount.innerHTML =
      summaryHtml(event, response, stored) +
      zonesHtml(event, response) +
      (McpResponses.campaigns(response).map(campaignHtml).join("") ||
        '<p class="rv-note">The server returned no campaigns for this event.</p>') +
      templatesHtml(response) +
      '<div class="rv-h">Raw response</div>' +
      '<p class="rv-note">Template code (compiledCampaignTemplates bundles) is left out when the response is saved.</p>' +
      '<div class="rv-json"></div>';
    const viewer = new JSONViewer();
    mount.querySelector(".rv-json").appendChild(viewer.getContainer());
    viewer.showJSON(response);
    return response;
  }

  function noResponseNote(event) {
    const reason = McpEvents.isFailed(event)
      ? "The request failed, so there was no response to read."
      : "No response was captured for this event. Responses are read from the page when the Personalization SDK reports them: " +
        "events logged before this version, or in tabs opened before the extension was installed or updated (reload the tab), have none. " +
        "Requests the SDK sends without waiting for a reply (campaign stats, errors) and SDKs too old to report responses have none either.";
    return `<p class="rv-note">${escapeHtml(reason)}</p>`;
  }

  /** Rows of [label, value, valueIsHtml]. */
  function kvHtml(rows) {
    return (
      '<dl class="kv">' +
      rows.map((r) => `<dt>${escapeHtml(r[0])}</dt><dd>${r[2] ? r[1] : escapeHtml(r[1])}</dd>`).join("") +
      "</dl>"
    );
  }

  function summaryHtml(event, response, stored) {
    const summary = McpResponses.summarize(response, event.payload, (event.response && event.response.size) || 0);
    const sent = McpResponses.sentUserId(event.payload);
    const rows = [
      [
        "Result",
        McpResponses.isError(summary)
          ? `<span class="badge badge-err">errorCode ${escapeHtml(summary.errorCode)}</span>`
          : `<span class="badge badge-ok">OK</span>${summary.errorCode != null ? " errorCode " + escapeHtml(summary.errorCode) : ""}`,
        true,
      ],
      ["Campaigns", String(summary.campaignCount)],
    ];
    if (summary.resolvedUserId) {
      rows.push([
        "Resolved user",
        escapeHtml(summary.resolvedUserId) +
          (summary.userChanged
            ? ` <span class="badge badge-warn" title="The event was sent with ${escapeHtml(sent)}">changed</span> sent as ${escapeHtml(sent)}`
            : ""),
        true,
      ]);
    }
    if (response.id) rows.push(["Response id", String(response.id)]);
    if (stored.receivedAt) rows.push(["Received", moment(stored.receivedAt).format("YYYY-MM-DD HH:mm:ss.SSS")]);
    if (summary.size) rows.push(["Size", formatKb(summary.size) + " (without template code)"]);
    return '<div class="rv-h">Response</div>' + kvHtml(rows);
  }

  function chips(list, cls) {
    return list.map((z) => `<span class="badge ${cls}">${escapeHtml(z)}</span>`).join(" ");
  }

  function zonesHtml(event, response) {
    const z = McpResponses.zones(event.payload, response);
    if (!z.requested.length && !z.filled.length) return "";
    const rows = [];
    if (z.requested.length) rows.push(["Requested", String(z.requested.length)]);
    rows.push(["Filled", z.filled.length ? chips(z.filled, "badge-ok") : "None", true]);
    if (z.empty.length) rows.push(["Empty", chips(z.empty, ""), true]);
    return (
      '<div class="rv-h">Content zones</div>' +
      '<p class="rv-note">Zones the event asked for (source.contentZones), and the ones a campaign in this response filled.' +
      (z.unrequested.length ? " Filled zones the event did not list are global or page-wide zones." : "") +
      "</p>" +
      kvHtml(rows)
    );
  }

  function campaignHtml(c) {
    const group = c.userGroup
      ? `<span class="badge ${/control/i.test(c.userGroup) ? "badge-warn" : ""}" title="User group">${escapeHtml(c.userGroup)}</span>`
      : "";
    const stateBadge = c.state ? `<span class="badge" title="Campaign state">${escapeHtml(c.state)}</span>` : "";
    const rows = [];
    if (c.experienceName || c.experienceId) {
      rows.push(["Experience", (c.experienceName || "-") + (c.experienceId ? " (" + c.experienceId + ")" : "")]);
    }
    rows.push(["Campaign id", c.campaignId || "-"]);
    if (c.contentZone) rows.push(["Content zone", c.contentZone]);
    if (c.templateNames.length) rows.push(["Template", c.templateNames.join(", ")]);
    if (c.campaignType || c.type) rows.push(["Type", [c.campaignType, c.type].filter(Boolean).join(" · ")]);
    if (c.hasJavascript) rows.push(["JavaScript", "The campaign has its own JavaScript (in the raw response)"]);
    c.recConfigs.forEach((r) => {
      const recipe =
        r.recipeLabel || r.recipeId ? (r.recipeLabel || "Recipe") + (r.recipeId ? " (" + r.recipeId + ")" : "") : "No recipe";
      rows.push([
        "Recommendations",
        recipe + " · " + (r.itemType || "items") + (r.maxResults != null ? " · up to " + r.maxResults : "") + " · " + r.path,
      ]);
    });
    return (
      '<section class="rv-campaign">' +
      `<div class="rv-campaign-head"><strong>${escapeHtml(c.campaignName)}</strong> ${group} ${stateBadge}</div>` +
      kvHtml(rows) +
      c.recLists.map(recListHtml).join("") +
      "</section>"
    );
  }

  function recListHtml(list) {
    return (
      `<div class="rv-recs-title">${escapeHtml(list.key)}: ${escapeHtml(plural(list.items.length, "item"))}</div>` +
      '<div class="rv-recs">' +
      list.items
        .map((it) => {
          const img = it.imageUrl
            ? `<img src="${escapeHtml(it.imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
            : '<span class="rv-rec-noimg"></span>';
          const name = escapeHtml(it.name || it.id || "Item");
          const title = it.url ? `<a href="${escapeHtml(it.url)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name;
          const price = it.price
            ? `<span class="rv-rec-price">${escapeHtml(it.price)}${it.regularPrice ? ` <s>${escapeHtml(it.regularPrice)}</s>` : ""}</span>`
            : "";
          const meta = [it.id ? "id " + it.id : "", it.stock ? "stock " + it.stock : ""].filter(Boolean).join(" · ");
          return (
            '<div class="rv-rec">' +
            img +
            `<span class="rv-rec-name">${title}</span>` +
            price +
            (it.note ? `<span class="rv-rec-note">${escapeHtml(it.note)}</span>` : "") +
            (meta ? `<span class="rv-rec-meta">${escapeHtml(meta)}</span>` : "") +
            "</div>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function templatesHtml(response) {
    const list = Array.isArray(response.compiledCampaignTemplates) ? response.compiledCampaignTemplates : [];
    if (!list.length) return "";
    return (
      '<div class="rv-h">Templates</div>' +
      kvHtml(
        list.map((t) => [
          String((t && t.id) || "-"),
          (t && t.name ? t.name + " · " : "") + (t && t.bundleSize ? formatKb(t.bundleSize) + " of template code" : "no code"),
        ])
      )
    );
  }

  /* ---------- Data Cloud context ---------- */

  async function renderContext(mount, event) {
    const id = ++renderId;
    const key = event.dcContext && event.dcContext.key;
    if (!key) {
      mount.innerHTML = noContextNote(event);
      return null;
    }
    mount.innerHTML = '<p class="rv-note">Loading the context...</p>';
    const stored = await readKey(key);
    if (id !== renderId || !mount.isConnected) return null;
    const ctx = stored && stored.context;
    if (!ctx) {
      mount.innerHTML = '<p class="rv-note">The context summary is saved, but the full context is no longer in storage.</p>';
      return null;
    }
    mount.innerHTML =
      errorsHtml(ctx) +
      interactionHtml(ctx) +
      mappedHtml(ctx, event) +
      sitemapHtml(ctx) +
      logHtml(ctx) +
      configHtml(ctx) +
      (ctx.actionEvent
        ? '<div class="rv-h">Interaction as sent by the site</div>' +
          '<p class="rv-note">The actionEvent the sitemap or SalesforceInteractions.sendEvent built, before the SDK mapped it to Data Cloud events.</p>' +
          '<div class="rv-json"></div>'
        : "");
    const mountJson = mount.querySelector(".rv-json");
    if (mountJson) {
      const viewer = new JSONViewer();
      mountJson.appendChild(viewer.getContainer());
      viewer.showJSON(ctx.actionEvent);
    }
    return ctx;
  }

  function noContextNote(event) {
    const reason =
      "No context was captured for this event. It is read from the page when the Data Cloud Web SDK sends: " +
      "events logged before this version, or in tabs opened before the extension was installed or updated (reload the tab), have none." +
      (McpEvents.isFailed(event) ? " This request also failed." : "");
    return `<p class="rv-note">${escapeHtml(reason)}</p>`;
  }

  function time(ms) {
    return ms ? moment(ms).format("HH:mm:ss.SSS") : "";
  }

  function errorsHtml(ctx) {
    const list = McpDcContext.errors(ctx);
    if (!list.length) return "";
    return (
      '<div class="rv-h">SDK errors</div>' +
      '<p class="rv-note">Errors the SDK reported (interactions:onException). Sitemap errors usually mean a selector or a custom function found nothing on this page.</p>' +
      list
        .map(
          (e) =>
            `<div class="rv-error${e.after ? " rv-error-send" : ""}">` +
            `<div class="rv-error-head"><span class="badge ${e.after ? "badge-err" : "badge-warn"}">${e.after ? "after send" : "before send"}</span>` +
            (e.status != null ? ` <span class="badge badge-err">HTTP ${escapeHtml(e.status)}</span>` : "") +
            (e.context ? ` <span class="rv-muted">${escapeHtml(e.context)}</span>` : "") +
            (e.at ? ` <span class="rv-muted">${escapeHtml(time(e.at))}</span>` : "") +
            "</div>" +
            `<div class="rv-error-msg">${escapeHtml(e.message)}</div></div>`
        )
        .join("")
    );
  }

  function interactionHtml(ctx) {
    const a = ctx.actionEvent || {};
    const inter = a.interaction && typeof a.interaction === "object" ? a.interaction : {};
    const source = a.source && typeof a.source === "object" ? a.source : {};
    const user = a.user && typeof a.user === "object" ? a.user : {};
    const rows = [];
    rows.push(["Interaction", inter.name || "-"]);
    if (inter.eventType) rows.push(["Event type", String(inter.eventType)]);
    rows.push([
      "Page type",
      source.pageType
        ? escapeHtml(source.pageType)
        : '<span class="badge badge-warn">none</span> the event has no source.pageType',
      true,
    ]);
    if (source.url) rows.push(["Page URL", String(source.url)]);
    const co = inter.catalogObject;
    if (co && typeof co === "object") {
      const name = co.attributes && co.attributes.name;
      rows.push(["Catalog object", [co.type, co.id, name].filter((x) => x != null && x !== "").join(" · ")]);
    }
    const line = inter.lineItem || (inter.order && inter.order.lineItems);
    if (Array.isArray(line)) rows.push(["Line items", String(line.length)]);
    else if (line && typeof line === "object") rows.push(["Line item", [line.catalogObjectType, line.catalogObjectId, line.quantity != null ? "qty " + line.quantity : ""].filter(Boolean).join(" · ")]);
    if (user.anonymousId) rows.push(["Anonymous id", String(user.anonymousId)]);
    if (user.attributes && typeof user.attributes === "object") {
      rows.push(["User attributes", Object.keys(user.attributes).slice(0, 12).join(", ") || "-"]);
    }
    if (Array.isArray(a.consents) && a.consents.length) {
      rows.push(["Consents", a.consents.map((c) => [c.provider, c.purpose, c.status].filter(Boolean).join(" · ")).join("; ")]);
    }
    if (ctx.suppressed) rows.push(["Data Cloud send", '<span class="badge badge-warn">suppressed</span> suppressDataCloudSend was set', true]);
    return '<div class="rv-h">Interaction</div>' + kvHtml(rows);
  }

  function mappedHtml(ctx, event) {
    const list = ctx.events || [];
    if (!list.length) return "";
    const current = McpDcContext.eventIds(event.payload)[0] || "";
    return (
      '<div class="rv-h">Sent to Data Cloud</div>' +
      `<p class="rv-note">The SDK mapped the interaction to ${escapeHtml(plural(list.length, "event"))} in this request.</p>` +
      '<table class="rv-table"><thead><tr><th>Event type</th><th>Category</th><th>Interaction</th><th>Event id</th></tr></thead><tbody>' +
      list
        .map(
          (e) =>
            `<tr${e.eventId && e.eventId === current ? ' class="rv-current" title="This row in the event list"' : ""}>` +
            `<td>${escapeHtml(e.eventType || "-")}</td><td>${escapeHtml(e.category || "-")}</td><td>${escapeHtml(e.interactionName || "-")}</td>` +
            `<td class="rv-mono">${escapeHtml(e.eventId.slice(0, 8))}</td></tr>`
        )
        .join("") +
      "</tbody></table>"
    );
  }

  function sitemapHtml(ctx) {
    const s = ctx.sitemap;
    if (!s) {
      return (
        '<div class="rv-h">Sitemap</div>' +
        '<p class="rv-note">No sitemap had initialised when this event was sent (events sent at start-up, such as MetadataUpdate, come before it, and sites without a sitemap send events from their own code).</p>'
      );
    }
    const matched = s.matched;
    const isDefault = !matched || (s.defaultPageType && matched === s.defaultPageType);
    const rows = [
      [
        "Matched page type",
        isDefault
          ? `<span class="badge badge-warn">${escapeHtml(matched || "none")}</span> no page type matched${s.defaultPageType ? ", so the default page config (" + escapeHtml(s.defaultPageType) + ") applies" : ""}`
          : `<span class="badge badge-ok">${escapeHtml(matched)}</span>`,
        true,
      ],
      [
        "Page types",
        s.pageTypes.map((p) => `<span class="badge${p === matched ? " badge-ok" : ""}">${escapeHtml(p)}</span>`).join(" ") || "-",
        true,
      ],
    ];
    let listeners = "";
    if (s.listeners.length) {
      const missing = s.listeners.filter((l) => !l.selectorFound).length;
      listeners =
        `<p class="rv-note">Listeners of the matched page type: ${escapeHtml(plural(s.listeners.length, "listener"))}` +
        (missing ? `, ${escapeHtml(missing)} with a selector not found on the page when the sitemap settled.` : ".") +
        "</p>" +
        '<table class="rv-table"><thead><tr><th>Event</th><th>Selector</th><th>Found</th></tr></thead><tbody>' +
        s.listeners
          .map(
            (l) =>
              `<tr><td>${escapeHtml(l.bind)}</td><td class="rv-mono">${escapeHtml(l.selector)}</td>` +
              `<td>${l.selectorFound ? '<span class="badge badge-ok">yes</span>' : '<span class="badge badge-warn">no</span>'}</td></tr>`
          )
          .join("") +
        "</tbody></table>";
    }
    return '<div class="rv-h">Sitemap</div>' + kvHtml(rows) + listeners;
  }

  function logHtml(ctx) {
    const log = ctx.log || [];
    if (!log.length) return "";
    const rel = (at) => {
      if (!at || !ctx.at) return "";
      const d = (at - ctx.at) / 1000;
      return (d >= 0 ? "+" : "") + d.toFixed(2) + "s";
    };
    return (
      '<div class="rv-h">SDK log on this page</div>' +
      '<p class="rv-note">What the SDK reported on this page up to this send. Times are relative to the send.</p>' +
      '<table class="rv-table"><tbody>' +
      log
        .map(
          (l) =>
            `<tr${l.type === "exception" ? ' class="rv-row-warn"' : ""}><td class="rv-mono rv-nowrap">${escapeHtml(rel(l.at))}</td>` +
            `<td><span class="badge">${escapeHtml(l.type)}</span></td><td>${escapeHtml(l.text)}</td></tr>`
        )
        .join("") +
      "</tbody></table>"
    );
  }

  function configHtml(ctx) {
    const c = ctx.config;
    if (!c) return "";
    const dcConf = (c.dataCloud && typeof c.dataCloud === "object" && c.dataCloud) || {};
    const auth = (dcConf.authenticator && typeof dcConf.authenticator === "object" && dcConf.authenticator) || {};
    const rate = dcConf.rateLimiting;
    const tt = dcConf.timeTracking;
    const rows = [];
    if (dcConf.tenantSpecificEndpoint) rows.push(["Endpoint", String(dcConf.tenantSpecificEndpoint)]);
    if (auth.appSourceId) rows.push(["App source id", String(auth.appSourceId)]);
    rows.push(["Cookie domain", c.cookieDomain ? String(c.cookieDomain) : "(page host)"]);
    if (Array.isArray(c.consents)) {
      rows.push(["Consents at init", c.consents.map((x) => [x.provider, x.purpose, x.status].filter(Boolean).join(" · ")).join("; ") || "none"]);
    }
    if (rate && typeof rate === "object") {
      rows.push([
        "Rate limiting",
        rate.enabled === false
          ? "off"
          : "on" + (rate.globalLimit ? " · " + rate.globalLimit + " per " + Math.round((rate.globalTimeRange || 0) / 1000) + "s" : ""),
      ]);
    }
    if (tt && typeof tt === "object") rows.push(["Time tracking", tt.enabled ? "on" : "off"]);
    return (
      '<div class="rv-h">SDK config</div>' +
      '<p class="rv-note">From interactions:onInit on this page. The full config is in Copy JSON.</p>' +
      kvHtml(rows)
    );
  }

  root.McpResponseView = { hasExtra, hasState, hasTabs, tabFor, badge, tabsHtml, load, loadExtra, render };
})(typeof self !== "undefined" ? self : this);
