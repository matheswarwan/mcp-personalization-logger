/*
 * Export helpers for the Event Explorer: Markdown for AI agents, JSON and a
 * self-contained HTML report. Pure functions, no DOM or chrome.* access, so
 * they run in the extension page and in Node tests alike.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.McpExport = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  const MASK = "[masked]";

  // Keys whose values are personal data or credentials.
  const SENSITIVE_KEY =
    /(e-?mail|phone|mobile|first_?name|last_?name|full_?name|street|address|postal|zip_?code|birth|dob|password|passwd|secret|token|authorization|cookie|ssn)/i;

  // Einstein Web Recommendations' email send ids on _etmc: not personal, so kept.
  const NOT_SENSITIVE_KEY = /^email_(job_id|list_id|landing_url_id|job_batch_id)$/;

  // Emails, also URL-encoded (%40) as they appear in page URLs.
  const EMAIL = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

  const DEFAULT_AGENT_PAYLOAD_CHARS = 4000;

  function maskValue(value) {
    if (typeof value === "string") return value.replace(EMAIL, MASK);
    if (Array.isArray(value)) return value.map(maskValue);
    if (value && typeof value === "object") {
      const out = {};
      Object.keys(value).forEach((key) => {
        const v = value[key];
        out[key] =
          SENSITIVE_KEY.test(key) && !NOT_SENSITIVE_KEY.test(key) && v !== null && typeof v !== "object"
            ? MASK
            : maskValue(v);
      });
      return out;
    }
    return value;
  }

  // GET beacons carry the whole payload base64-encoded in ?event=. The decoded
  // payload is exported separately, so drop the blob from the URL.
  /** Page state with personal data hidden: the usual masking, and every cookie value (a cookie can be a login session). */
  function maskPageState(data) {
    const out = maskValue(data);
    if (out && Array.isArray(out.cookies)) out.cookies = out.cookies.map((c) => (c && typeof c === "object" ? Object.assign({}, c, { value: MASK }) : c));
    return out;
  }

  function shortenRequestUrl(url) {
    if (!url) return "";
    try {
      const parsed = new URL(url);
      if (parsed.searchParams.has("event")) {
        parsed.searchParams.set("event", "DECODED_BELOW");
      }
      // Einstein Web Recommendations collect calls carry the JSON in ?payload=.
      if (/^\/c2\/[^/]+\/[a-z_]+\/?$/.test(parsed.pathname) && parsed.searchParams.has("payload")) {
        parsed.searchParams.set("payload", "DECODED_BELOW");
      }
      // Einstein recommendation clicks carry an encoded token in the path.
      if (/^\/redirect\/v3./.test(parsed.pathname) && /(^|\.)collect\.igodigital\.com$/.test(parsed.hostname)) {
        parsed.pathname = "/redirect/v3DECODED_BELOW";
      }
      return decodeURIComponent(parsed.toString());
    } catch (_) {
      return String(url);
    }
  }

  function statusLabel(statusCode) {
    return statusCode == null ? "transport error" : String(statusCode);
  }

  function isError(statusCode) {
    return statusCode == null || statusCode < 200 || statusCode >= 400;
  }

  function sdkLabel(sdk) {
    if (sdk === "data-cloud") return "Data Cloud Web SDK";
    if (sdk === "einstein") return "Einstein Web Recommendations (collect.igodigital.com)";
    return "Interaction Studio (Personalization, Evergage beacon)";
  }

  function isoLocal(ts) {
    const d = new Date(ts);
    const pad = (n, w) => String(n).padStart(w || 2, "0");
    const offsetMin = -d.getTimezoneOffset();
    const sign = offsetMin >= 0 ? "+" : "-";
    const abs = Math.abs(offsetMin);
    return (
      d.getFullYear() +
      "-" +
      pad(d.getMonth() + 1) +
      "-" +
      pad(d.getDate()) +
      " " +
      pad(d.getHours()) +
      ":" +
      pad(d.getMinutes()) +
      ":" +
      pad(d.getSeconds()) +
      "." +
      pad(d.getMilliseconds(), 3) +
      " " +
      sign +
      pad(Math.floor(abs / 60)) +
      ":" +
      pad(abs % 60)
    );
  }

  /**
   * events: normalized explorer events ({ ts, site, sdk, action, itemAction,
   * pageType, pageUrl, statusCode, url, payload }).
   * meta: { extensionVersion, scope, filters: { timeRange, search, status },
   * exportedAt, maskPersonalData }.
   */
  function buildExportModel(events, meta) {
    const options = meta || {};
    const mask = options.maskPersonalData !== false;
    const sorted = (events || []).slice().sort((a, b) => a.ts - b.ts);
    // Screenshot key -> the first exported event that shows it.
    const shotEvents = {};

    const rows = sorted.map((event, index) => {
      const payload = mask ? maskValue(event.payload || {}) : event.payload || {};
      // The explorer falls back to the beacon URL when a payload has no page
      // URL; that is not a page, so leave it out.
      const rawPage = event.pageUrl && event.pageUrl !== event.url ? event.pageUrl : "";
      const pageUrl = mask ? maskValue(rawPage) : rawPage;
      const requestUrl = shortenRequestUrl(event.url);
      const row = {
        n: index + 1,
        timestamp: event.ts,
        isoTime: new Date(event.ts).toISOString(),
        localTime: isoLocal(event.ts),
        site: event.site || "",
        sdk: event.sdk || "evergage",
        action: event.action || "Event",
        itemAction: event.itemAction || "",
        pageType: event.pageType || "",
        pageUrl,
        statusCode: event.statusCode == null ? null : event.statusCode,
        requestUrl: mask ? maskValue(requestUrl) : requestUrl,
        payload,
      };
      if (event.etmc && event.etmc.found) {
        const etmc = { loaded: !!event.etmc.loaded, value: event.etmc.value };
        row.etmc = mask ? maskValue(etmc) : etmc;
      }
      // Set by the Explorer when "Include page state" is ticked (js/page-state-view.js load).
      if (event.pageStateData) {
        // The screenshot is set aside: an image has nothing to mask, and events often share one.
        const data = Object.assign({}, event.pageStateData);
        const shot = data.screenshot;
        delete data.screenshot;
        row.pageState = mask ? maskPageState(data) : data;
        if (shot && typeof shot === "object") {
          const copy = Object.assign({}, shot);
          delete copy.key;
          if (shot.key && shot.dataUrl) {
            if (shotEvents[shot.key]) {
              delete copy.dataUrl;
              copy.sameAsEvent = shotEvents[shot.key];
            } else {
              shotEvents[shot.key] = row.n;
            }
          }
          if (mask && copy.pageUrl) copy.pageUrl = maskValue(copy.pageUrl);
          row.pageState.screenshot = copy;
        } else if (shot) {
          row.pageState.screenshot = shot;
        }
      }
      return row;
    });

    const byAction = {};
    const pages = {};
    const sites = {};
    rows.forEach((row) => {
      const a = (byAction[row.action] = byAction[row.action] || {
        action: row.action,
        count: 0,
        errors: 0,
      });
      a.count += 1;
      if (isError(row.statusCode)) a.errors += 1;
      if (row.pageUrl) pages[row.pageUrl] = (pages[row.pageUrl] || 0) + 1;
      if (row.site) sites[row.site] = (sites[row.site] || 0) + 1;
    });

    const toSortedList = (obj, keyName) =>
      Object.keys(obj)
        .map((k) => ({ [keyName]: k, count: obj[k] }))
        .sort((x, y) => y.count - x.count);

    return {
      title: "Marketing Cloud Personalization events",
      exportedAt: options.exportedAt || new Date().toISOString(),
      extensionVersion: options.extensionVersion || "",
      scope: options.scope || "",
      filters: maskFilters(options.filters || {}, mask),
      personalDataMasked: mask,
      summary: {
        count: rows.length,
        errors: rows.filter((r) => isError(r.statusCode)).length,
        firstEvent: rows.length ? rows[0].isoTime : null,
        lastEvent: rows.length ? rows[rows.length - 1].isoTime : null,
        sites: toSortedList(sites, "site"),
        actions: Object.keys(byAction)
          .map((k) => byAction[k])
          .sort((x, y) => y.count - x.count),
        pages: toSortedList(pages, "url"),
      },
      events: rows,
    };
  }

  /** A user filter names a person (an email or login id), so mask it with the payloads. */
  function maskFilters(filters, mask) {
    if (!mask || !Array.isArray(filters.facets)) return filters;
    return Object.assign({}, filters, {
      facets: filters.facets.map((f) =>
        Object.assign({}, f, { value: f.field === "User" ? MASK : maskValue(String(f.value)) })
      ),
    });
  }

  function describeFilters(filters) {
    const parts = [];
    if (filters.timeRange) parts.push("time range " + filters.timeRange);
    if (filters.search) parts.push('search "' + filters.search + '"');
    if (filters.status && filters.status !== "all") {
      parts.push("status " + filters.status);
    }
    (filters.facets || []).forEach((f) => {
      parts.push(String(f.field).toLowerCase() + ' "' + f.value + '"');
    });
    return parts.length ? parts.join(", ") : "none";
  }

  function mdCell(value) {
    return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  }

  function fence(text) {
    // Use a fence longer than any backtick run inside the payload.
    const runs = String(text).match(/`+/g) || [];
    const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
    return "`".repeat(Math.max(3, longest + 1));
  }

  /**
   * options.maxPayloadChars: cut each payload's JSON at this length (0 or
   * missing means no limit). Copy for agent uses a limit so the text fits in a
   * prompt; Download Markdown does not.
   */
  function toMarkdown(model, options) {
    const maxChars = (options && options.maxPayloadChars) || 0;
    const s = model.summary;
    const lines = [];

    lines.push("# " + model.title, "");
    lines.push(
      "Captured in the browser by the Interaction Studio (MCP) Logger extension" +
        (model.extensionVersion ? " " + model.extensionVersion : "") +
        ". Each event is a request the page sent to Marketing Cloud Personalization (Evergage) the Data Cloud Web SDK or Einstein Web Recommendations (collect.igodigital.com); the payload is the decoded request body.",
      ""
    );
    lines.push("- Exported: " + model.exportedAt);
    if (model.scope) lines.push("- Scope: " + model.scope);
    lines.push("- Filters: " + describeFilters(model.filters));
    lines.push(
      "- Events: " +
        s.count +
        (s.count ? " (" + s.firstEvent + " to " + s.lastEvent + ")" : "") +
        ", " +
        s.errors +
        " failed"
    );
    lines.push(
      "- Personal data: " +
        (model.personalDataMasked
          ? "masked (emails and fields such as email, phone, name, address, token show as " + MASK + ")"
          : "not masked")
    );
    lines.push("");

    if (!s.count) {
      lines.push("No events match the current filters.");
      return lines.join("\n") + "\n";
    }

    lines.push("## Summary", "");
    lines.push("| Action | Count | Failed |", "| --- | ---: | ---: |");
    s.actions.forEach((a) => {
      lines.push("| " + mdCell(a.action) + " | " + a.count + " | " + a.errors + " |");
    });
    lines.push("");

    if (s.sites.length > 1) {
      lines.push("Sites:", "");
      s.sites.forEach((x) => lines.push("- " + x.site + " (" + x.count + ")"));
      lines.push("");
    }

    if (s.pages.length) {
      lines.push("Pages:", "");
      s.pages.slice(0, 20).forEach((p) => lines.push("- " + p.url + " (" + p.count + ")"));
      if (s.pages.length > 20) lines.push("- ... " + (s.pages.length - 20) + " more");
      lines.push("");
    }

    const failed = model.events.filter((e) => isError(e.statusCode));
    if (failed.length) {
      lines.push("Failed requests:", "");
      failed.forEach((e) =>
        lines.push(
          "- #" + e.n + " " + e.action + " at " + e.localTime + ": " + statusLabel(e.statusCode)
        )
      );
      lines.push("");
    }

    lines.push("## Events (oldest first)", "");
    model.events.forEach((e) => {
      lines.push(
        "### " + e.n + ". " + e.action + " (" + e.localTime + ", " + statusLabel(e.statusCode) + ")",
        ""
      );
      if (e.itemAction) lines.push("- Item action: " + e.itemAction);
      if (e.pageType) lines.push("- Page type: " + e.pageType);
      if (e.pageUrl) lines.push("- Page: " + e.pageUrl);
      lines.push("- Site: " + e.site);
      lines.push("- SDK: " + sdkLabel(e.sdk));
      if (e.requestUrl) lines.push("- Request: " + e.requestUrl);
      lines.push("");

      let json = JSON.stringify(e.payload, null, 2);
      let cut = 0;
      if (maxChars && json.length > maxChars) {
        cut = json.length - maxChars;
        json = json.slice(0, maxChars);
      }
      const f = fence(json);
      lines.push(f + "json", json, f);
      if (cut) {
        lines.push(
          "",
          "(Payload cut short: " + cut + " more characters. Use Download Markdown or JSON for the full payload.)"
        );
      }
      if (e.etmc) {
        const etmcJson = JSON.stringify(e.etmc.value, null, 2) || "null";
        const g = fence(etmcJson);
        lines.push(
          "",
          "window._etmc on the page when it was sent" + (e.etmc.loaded ? "" : " (collect.js not loaded yet: queued pushes)") + ":",
          "",
          g + "json",
          etmcJson,
          g
        );
      }
      if (e.pageState) {
        // An image does not belong in Markdown: its size and time stay, the picture is in JSON and HTML downloads.
        let stateJson = JSON.stringify(e.pageState, (k, v) => (k === "dataUrl" ? undefined : v), 2) || "null";
        let stateCut = 0;
        if (maxChars && stateJson.length > maxChars) {
          stateCut = stateJson.length - maxChars;
          stateJson = stateJson.slice(0, maxChars);
        }
        const g = fence(stateJson);
        lines.push(
          "",
          "Page state when it was sent (data layer, SDK state, cookies, watches; the screenshot itself is in the JSON and HTML downloads):",
          "",
          g + "json",
          stateJson,
          g
        );
        if (stateCut) lines.push("", "(Page state cut short: " + stateCut + " more characters.)");
      }
      lines.push("");
    });

    return lines.join("\n");
  }

  function toJson(model) {
    return JSON.stringify(model, null, 2);
  }

  function esc(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /**
   * JSON as a tree that folds without scripts: every object and array is a <details>.
   * The first levels start open; long lists start with their items closed, each showing
   * the start of its content. openDepth: how many levels start open (default 2).
   */
  function jsonTree(value, openDepth) {
    const depthOpen = openDepth == null ? 2 : openDepth;
    const leaf = (v) => {
      if (v === null || v === undefined) return '<span class="jz">null</span>';
      if (typeof v === "string") return '<span class="js">' + esc(JSON.stringify(v)) + "</span>";
      if (typeof v === "number") return '<span class="jn">' + esc(String(v)) + "</span>";
      if (typeof v === "boolean") return '<span class="jb">' + v + "</span>";
      return esc(String(v));
    };
    const peek = (v) => {
      let text = "";
      try {
        text = JSON.stringify(v) || "";
      } catch (_) {}
      return text.length > 90 ? text.slice(0, 90) + "…" : text;
    };
    const node = (v, key, depth, open) => {
      const label = key === null ? "" : '<span class="jk">' + esc(key) + "</span>: ";
      if (v === null || typeof v !== "object") return '<div class="jl">' + label + leaf(v) + "</div>";
      const isArray = Array.isArray(v);
      const keys = isArray ? v.map((_, i) => i) : Object.keys(v);
      if (!keys.length) return '<div class="jl">' + label + (isArray ? "[]" : "{}") + "</div>";
      // In a long list every item starts closed, so the list can be scanned.
      const childOpen = depth + 1 < depthOpen && !(isArray && keys.length > 5);
      const count = keys.length + (isArray ? (keys.length === 1 ? " item" : " items") : keys.length === 1 ? " key" : " keys");
      return (
        '<details class="j"' + (open ? " open" : "") + "><summary>" + label +
        '<span class="jc">' + (isArray ? "[" : "{") + count + (isArray ? "]" : "}") + "</span>" +
        ' <span class="jp">' + esc(peek(v)) + "</span></summary>" +
        keys.map((k) => node(v[k], isArray ? String(k) : k, depth + 1, childOpen)).join("") +
        "</details>"
      );
    };
    return '<div class="json">' + node(value, null, 0, true) + "</div>";
  }

  /** Page state in the HTML report: the screenshot as an image, the rest as JSON. */
  function pageStateHtml(state) {
    if (!state) return "";
    const shot = state.screenshot;
    let picture = "";
    if (typeof shot === "string") {
      picture = "<p>" + esc(shot) + "</p>";
    } else if (shot && typeof shot === "object") {
      const facts = [
        shot.width && shot.height ? shot.width + " x " + shot.height : "",
        shot.msAfterRequest != null ? shot.msAfterRequest + " ms after the request" : "",
      ].filter(Boolean).join(", ");
      // Only a base64 JPEG is put in the page.
      if (typeof shot.dataUrl === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(shot.dataUrl)) {
        picture = "<p>Screenshot" + (facts ? " (" + esc(facts) + ")" : "") + ':</p><img class="shot" alt="Screenshot of the page when the event was sent" src="' + shot.dataUrl + '">';
      } else if (shot.sameAsEvent) {
        picture = "<p>Screenshot: the same one as event " + esc(shot.sameAsEvent) + " (events sent within a second share it).</p>";
      }
    }
    const rest = JSON.parse(JSON.stringify(state, (k, v) => (k === "dataUrl" ? undefined : v)) || "null");
    return "<p>Page state when it was sent:</p>" + picture + jsonTree(rest, 3);
  }

  function toHtmlReport(model) {
    const s = model.summary;
    const actionRows = s.actions
      .map(
        (a) =>
          "<tr><td>" +
          esc(a.action) +
          '</td><td class="num">' +
          a.count +
          '</td><td class="num' +
          (a.errors ? " bad" : "") +
          '">' +
          a.errors +
          "</td></tr>"
      )
      .join("");

    const pageItems = s.pages
      .slice(0, 50)
      .map((p) => "<li>" + esc(p.url) + ' <span class="muted">(' + p.count + ")</span></li>")
      .join("");

    const events = model.events
      .map((e) => {
        const bad = isError(e.statusCode);
        const facts = [
          e.itemAction ? ["Item action", e.itemAction] : null,
          e.pageType ? ["Page type", e.pageType] : null,
          e.pageUrl ? ["Page", e.pageUrl] : null,
          ["Site", e.site],
          ["SDK", sdkLabel(e.sdk)],
          e.requestUrl ? ["Request", e.requestUrl] : null,
        ]
          .filter(Boolean)
          .map((f) => "<dt>" + esc(f[0]) + "</dt><dd>" + esc(f[1]) + "</dd>")
          .join("");
        return (
          '<details class="event' +
          (bad ? " failed" : "") +
          '"><summary><span class="n">' +
          e.n +
          '</span><span class="action">' +
          esc(e.action) +
          '</span><span class="status ' +
          (bad ? "bad" : "ok") +
          '">' +
          esc(statusLabel(e.statusCode)) +
          '</span><span class="time">' +
          esc(e.localTime) +
          "</span></summary><dl>" +
          facts +
          "</dl>" +
          jsonTree(e.payload, 3) +
          (e.etmc
            ? "<p>window._etmc on the page when it was sent" +
              (e.etmc.loaded ? "" : " (collect.js not loaded yet: queued pushes)") +
              ":</p>" +
              jsonTree(e.etmc.value == null ? null : e.etmc.value)
            : "") +
          pageStateHtml(e.pageState) +
          "</details>"
        );
      })
      .join("\n");

    const scopeLine = model.scope ? "<li>Scope: " + esc(model.scope) + "</li>" : "";

    return (
      "<!doctype html>\n" +
      '<html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      "<title>MCP Event Report</title><style>" +
      ":root{--bg:#f6f8fa;--surface:#fff;--ink:#1c2b36;--muted:#5f7383;--line:#d5e0e8;--ok:#1f8a5b;--bad:#c23b3b;--code:#f0f4f7}" +
      "@media (prefers-color-scheme:dark){:root{--bg:#11171c;--surface:#1a2228;--ink:#e3eaef;--muted:#93a4b1;--line:#2c3a44;--ok:#4cc38a;--bad:#ef6f6f;--code:#141b20}}" +
      "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif}" +
      "main{max-width:1000px;margin:0 auto;padding:24px 16px 48px}h1{font-size:1.4rem;margin:0 0 4px}h2{font-size:1.1rem;margin:28px 0 10px}" +
      ".muted{color:var(--muted)}ul.meta{padding-left:18px;color:var(--muted)}" +
      "table{border-collapse:collapse;width:100%;background:var(--surface);border:1px solid var(--line)}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line)}" +
      "td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}.bad{color:var(--bad)}" +
      "ol.pages{background:var(--surface);border:1px solid var(--line);padding:10px 10px 10px 34px;word-break:break-all;margin:0}" +
      "details.event{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--ok);border-radius:6px;margin:0 0 8px}" +
      "details.event.failed{border-left-color:var(--bad)}" +
      ".json{padding:10px 12px;background:var(--code);border-top:1px solid var(--line);overflow:auto;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}" +
      ".json details.j>summary{display:block;padding:0;cursor:pointer;white-space:nowrap}.json details.j>summary::before{content:'\\25B8';display:inline-block;width:14px;color:var(--muted)}" +
      ".json details.j[open]>summary::before{content:'\\25BE'}.json details.j[open]>summary .jp{display:none}" +
      ".json details.j>details.j,.json details.j>.jl{margin-left:18px}.json .jl{padding-left:14px;white-space:pre-wrap;word-break:break-word}" +
      ".json .jk{color:var(--ink)}.json .jc,.json .jp,.json .jz{color:var(--muted)}.json .js{color:var(--ok)}.json .jn,.json .jb{color:#b0683a}" +
      "img.shot{display:block;max-width:100%;height:auto;margin:0 12px 10px;border:1px solid var(--line);border-radius:4px}details.event p{margin:8px 12px}" +
      "summary{cursor:pointer;display:flex;flex-wrap:wrap;gap:6px 12px;align-items:baseline;padding:8px 12px}" +
      "summary .n{color:var(--muted);min-width:2.5em}summary .action{font-weight:600;flex:1 1 200px}" +
      "summary .status.ok{color:var(--ok)}summary .status.bad{color:var(--bad)}summary .time{color:var(--muted);font-variant-numeric:tabular-nums}" +
      "dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:0;padding:4px 12px 8px;font-size:.9rem}dt{color:var(--muted)}dd{margin:0;word-break:break-all}" +
      "pre{margin:0;padding:12px;background:var(--code);border-top:1px solid var(--line);overflow:auto;font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}" +
      "</style></head><body><main>" +
      "<h1>" +
      esc(model.title) +
      "</h1>" +
      '<p class="muted">Captured by the Interaction Studio (MCP) Logger extension' +
      (model.extensionVersion ? " " + esc(model.extensionVersion) : "") +
      ".</p>" +
      '<ul class="meta"><li>Exported: ' +
      esc(model.exportedAt) +
      "</li>" +
      scopeLine +
      "<li>Filters: " +
      esc(describeFilters(model.filters)) +
      "</li><li>Events: " +
      s.count +
      (s.count ? " (" + esc(s.firstEvent) + " to " + esc(s.lastEvent) + ")" : "") +
      ", " +
      s.errors +
      " failed</li><li>Personal data: " +
      (model.personalDataMasked ? "masked" : "not masked") +
      "</li></ul>" +
      (s.count
        ? "<h2>Summary</h2><table><thead><tr><th>Action</th><th class=\"num\">Count</th><th class=\"num\">Failed</th></tr></thead><tbody>" +
          actionRows +
          "</tbody></table>" +
          (pageItems ? "<h2>Pages</h2><ol class=\"pages\">" + pageItems + "</ol>" : "") +
          "<h2>Events (oldest first)</h2>" +
          events
        : "<p>No events match the current filters.</p>") +
      "</main></body></html>\n"
    );
  }

  function fileStamp(date) {
    const d = date || new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return (
      d.getFullYear() +
      pad(d.getMonth() + 1) +
      pad(d.getDate()) +
      "-" +
      pad(d.getHours()) +
      pad(d.getMinutes()) +
      pad(d.getSeconds())
    );
  }

  function slug(value, fallback) {
    const out = String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);
    return out || fallback || "events";
  }

  return {
    MASK,
    DEFAULT_AGENT_PAYLOAD_CHARS,
    maskValue,
    shortenRequestUrl,
    buildExportModel,
    toMarkdown,
    toJson,
    toHtmlReport,
    fileStamp,
    slug,
  };
});
