/*
 * The Page state tab of the event details, shared by the Event Explorer and the popup:
 * screenshot, data layer (entries pushed since the previous event first), SDK state,
 * cookies and watches, each marked when it changed since the previous event.
 * Needs McpPageState, JSONViewer and moment. Styles: css/response-view.css (.ps-*).
 */
(function (root) {
  const MAX_OPEN_NEW = 10;
  const MAX_EARLIER_SHOWN = 300;

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function plural(n, word, many) {
    return n + " " + (n === 1 ? word : many || word + "s");
  }

  function has(event) {
    return !!(event && event.pageState && typeof event.pageState === "object");
  }

  function countsOf(event) {
    const dl = has(event) && event.pageState.dl;
    return dl && dl.counts && typeof dl.counts === "object" ? dl.counts : {};
  }

  /** Row badge: what was captured with the event; "" when nothing was. */
  function badge(event) {
    if (!has(event)) return "";
    const ps = event.pageState;
    const parts = ps.parts || {};
    const what = [];
    const counts = countsOf(event);
    Object.keys(counts).forEach((name) => what.push(name + ": " + plural(counts[name], "entry", "entries")));
    if (parts.layers) what.push("data layer object");
    if (parts.sdk) what.push("SDK state");
    if (parts.cookies) what.push("cookies");
    if (parts.watches) what.push("watches");
    if (ps.shot) what.push("screenshot");
    if (!what.length) return "";
    const label = ps.shot ? (what.length > 1 ? "state + shot" : "shot") : "state";
    return `<span class="badge rv-badge ps-badge" title="Page state captured: ${escapeHtml(what.join(", "))}">${label}</span>`;
  }

  /**
   * The events captured just before this one: on the same page load (for the data layer)
   * and on the same site (for the snapshots). A batch's events share one capture, so
   * events with the same capture time are not "previous".
   */
  function previous(event, events) {
    const ps = event.pageState;
    const key = ps.dl && ps.dl.key;
    let page = null;
    let any = null;
    (events || []).forEach((e) => {
      if (!has(e) || e.site !== event.site || !(e.pageState.at < ps.at)) return;
      if (!any || e.pageState.at > any.pageState.at) any = e;
      if (key && e.pageState.dl && e.pageState.dl.key === key && (!page || e.pageState.at > page.pageState.at)) page = e;
    });
    return { page, any };
  }

  async function readKeys(keys) {
    const list = [...new Set(keys.filter(Boolean))];
    if (!list.length) return {};
    try {
      return (await chrome.storage.local.get(list)) || {};
    } catch (_) {
      return {};
    }
  }

  function partKeys(event) {
    return has(event) && event.pageState.parts ? Object.values(event.pageState.parts) : [];
  }

  function snapValue(stored, key) {
    const item = key ? stored[key] : null;
    return item && typeof item === "object" ? item.value : undefined;
  }

  function same(a, b) {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch (_) {
      return false;
    }
  }

  /**
   * What the tab shows, for Copy JSON, Download and exports: null when nothing is stored.
   * options.events: all events (to find the previous one). options.compact: only the data
   * layer entries pushed since the previous captured event, for exports of many events.
   * options.image: add the screenshot itself (key and dataUrl), for JSON and HTML downloads.
   */
  async function load(event, options) {
    if (!has(event)) return null;
    const ps = event.pageState;
    const parts = ps.parts || {};
    const stored = await readKeys([ps.dl && ps.dl.key, ps.shot].concat(partKeys(event)));
    const out = { capturedAt: new Date(ps.at).toISOString(), pageUrl: ps.pageUrl || "" };
    const counts = countsOf(event);
    const record = ps.dl ? stored[ps.dl.key] : null;
    const prev = options && options.compact ? previous(event, options.events).page : null;
    Object.keys(counts).forEach((name) => {
      const layer = record && record.layers && record.layers[name];
      const entries = layer && Array.isArray(layer.entries) ? layer.entries.slice(0, counts[name]) : null;
      out.dataLayers = out.dataLayers || {};
      if (!entries) {
        out.dataLayers[name] = { entriesWhenSent: counts[name], note: "The entries are no longer in storage." };
      } else if (options && options.compact) {
        const from = Math.min(entries.length, prev ? countsOf(prev)[name] || 0 : 0);
        out.dataLayers[name] = { entriesWhenSent: counts[name], firstNewIndex: from, pushedSincePreviousCapturedEvent: entries.slice(from) };
      } else {
        out.dataLayers[name] = { entriesWhenSent: counts[name], entries };
      }
    });
    const objects = snapValue(stored, parts.layers);
    if (objects && typeof objects === "object") out.dataLayers = Object.assign(out.dataLayers || {}, objects);
    if (ps.missing && ps.missing.length) out.dataLayersNotFound = ps.missing;
    ["sdk", "cookies", "watches"].forEach((part) => {
      if (!parts[part]) return;
      const value = snapValue(stored, parts[part]);
      out[part] = value === undefined ? "(no longer in storage)" : part === "cookies" && value ? value.cookies : value;
    });
    const shot = ps.shot ? stored[ps.shot] : null;
    if (shot && shot.dataUrl) {
      out.screenshot = { takenAt: new Date(shot.at).toISOString(), width: shot.width, height: shot.height };
      if (shot.requestedAt) out.screenshot.msAfterRequest = Math.max(0, shot.at - shot.requestedAt);
      if (shot.pageUrl) out.screenshot.pageUrl = shot.pageUrl;
      if (options && options.image) Object.assign(out.screenshot, { key: ps.shot, dataUrl: shot.dataUrl });
    }
    else if (ps.shot || ps.shotNote) out.screenshot = ps.shotNote || (shot && shot.note) || "(not in storage)";
    if (ps.error) out.error = ps.error;
    return out;
  }

  /* ---------- Rendering ---------- */

  let renderId = 0;

  function showJson(mount, data) {
    try {
      const viewer = new JSONViewer();
      mount.appendChild(viewer.getContainer());
      viewer.showJSON(data);
    } catch (_) {
      // The value comes from the page; show it as text if the viewer refuses it.
      const pre = document.createElement("pre");
      pre.className = "json-viewer";
      pre.textContent = JSON.stringify(data, null, 2);
      mount.appendChild(pre);
    }
  }

  function preview(value) {
    let text = "";
    try {
      text = JSON.stringify(value) || "";
    } catch (_) {}
    return text.length > 90 ? text.slice(0, 90) + "…" : text;
  }

  function changedBadge(kind) {
    if (kind === "new") return ' <span class="badge badge-accent ps-mark">new</span>';
    if (kind === "changed") return ' <span class="badge badge-warn ps-mark" title="Different from the previous event">changed</span>';
    return "";
  }

  /** A short name for a data layer entry: its event, or what gtag() was called with. */
  function entryLabel(entry) {
    if (typeof entry === "string") return entry.length > 80 ? entry.slice(0, 80) + "…" : entry;
    if (Array.isArray(entry)) return entry.slice(0, 2).filter((x) => typeof x === "string").join(" ") || "array";
    if (entry && typeof entry === "object") {
      if (typeof entry.event === "string") return entry.event;
      const keys = Object.keys(entry);
      return keys.slice(0, 3).join(", ") + (keys.length > 3 ? ", …" : "");
    }
    return String(entry);
  }

  async function render(mount, event, events) {
    const id = ++renderId;
    if (!has(event)) {
      mount.innerHTML = '<p class="rv-note">No page state was captured for this event.</p>';
      return null;
    }
    const ps = event.pageState;
    const parts = ps.parts || {};
    mount.innerHTML = '<p class="rv-note">Loading the page state...</p>';
    const prev = previous(event, events);
    const prevParts = (prev.any && prev.any.pageState.parts) || {};
    const stored = await readKeys(
      [ps.dl && ps.dl.key, ps.shot].concat(
        partKeys(event),
        // The previous event's snapshots, only where they differ.
        Object.keys(parts).filter((p) => prevParts[p] && prevParts[p] !== parts[p]).map((p) => prevParts[p])
      )
    );
    if (id !== renderId || !mount.isConnected) return null;

    const jsons = [];
    const jsonMount = (value) => `<div class="ps-json" data-ps-json="${jsons.push(value) - 1}"></div>`;
    /** A value in a table cell: text, or a line that opens to the JSON viewer. */
    const valueCell = (value) => {
      if (value === null || typeof value !== "object") return `<span class="rv-mono">${escapeHtml(value === null ? "null" : String(value))}</span>`;
      return `<details class="ps-val"><summary class="rv-mono">${escapeHtml(preview(value))}</summary>${jsonMount(value)}</details>`;
    };
    /** "changed" when the part differs from the previous event's and this value is not in it. */
    const changeOf = (part, pick) => {
      if (!prevParts[part] || prevParts[part] === parts[part]) return () => "";
      const before = snapValue(stored, prevParts[part]);
      if (before === undefined) return () => "";
      return (key, value) => {
        const old = pick(before, key);
        return old === undefined ? "new" : same(old, value) ? "" : "changed";
      };
    };
    const sectionState = (part) =>
      !prev.any || !prevParts[part]
        ? ""
        : prevParts[part] === parts[part]
          ? ' <span class="ps-same">same as the previous event</span>'
          : changedBadge("changed");

    const html = [];
    const head = [["Captured", moment(ps.at).format("YYYY-MM-DD HH:mm:ss.SSS")]];
    if (ps.pageUrl) head.push(["Page", ps.pageUrl]);
    html.push('<dl class="kv">' + head.map((r) => `<dt>${escapeHtml(r[0])}</dt><dd>${escapeHtml(r[1])}</dd>`).join("") + "</dl>");
    if (ps.error) html.push(`<p class="rv-note ps-warn">${escapeHtml(ps.error)}</p>`);

    /* Screenshot */
    const shot = ps.shot ? stored[ps.shot] : null;
    if (ps.shot || ps.shotNote) {
      html.push('<div class="rv-h">Screenshot</div>');
      if (shot && typeof shot.dataUrl === "string" && shot.dataUrl.indexOf("data:image/jpeg;base64,") === 0) {
        const after = shot.requestedAt ? Math.max(0, shot.at - shot.requestedAt) : 0;
        const moved = shot.urlAtRequest && shot.pageUrl && shot.urlAtRequest !== shot.pageUrl;
        html.push(
          `<p class="rv-note">The visible part of the tab ${escapeHtml(after ? after + " ms after the request was seen" : "when the request was seen")} (${escapeHtml(shot.width)} x ${escapeHtml(shot.height)}). Events a tab sends within a second share one screenshot. The wait is set in Tools &gt; Page state capture.</p>` +
            (moved ? `<p class="rv-note ps-warn">By then the tab had moved to ${escapeHtml(shot.pageUrl)}.</p>` : "") +
            `<button type="button" class="ps-shot" data-ps-shot="open" title="Open full size"><img src="${escapeHtml(shot.dataUrl)}" alt="Screenshot of the page when the event was sent" /></button>` +
            '<div class="ps-actions"><button type="button" class="btn btn-sm" data-ps-shot="open">Open full size</button>' +
            '<button type="button" class="btn btn-sm" data-ps-shot="download">Download</button></div>'
        );
      } else {
        html.push(
          `<p class="rv-note">${escapeHtml(
            ps.shotNote ||
              (shot && shot.note) ||
              (Date.now() - ps.at < 15000
                ? "The screenshot is still being taken. Select the event again in a moment."
                : "The screenshot is no longer in storage (only the latest are kept; see Tools > Page state capture).")
          )}</p>`
        );
      }
    }

    /* Data layers kept per page load */
    const counts = countsOf(event);
    const record = ps.dl ? stored[ps.dl.key] : null;
    Object.keys(counts).forEach((name) => {
      const count = counts[name];
      const layer = record && record.layers && record.layers[name];
      html.push(`<div class="rv-h ps-name">${escapeHtml(name)}</div>`);
      if (!layer || !Array.isArray(layer.entries)) {
        html.push(`<p class="rv-note">${escapeHtml(plural(count, "entry", "entries"))} when this event was sent, but they are no longer in storage.</p>`);
        return;
      }
      const entries = layer.entries.slice(0, count);
      const from = Math.min(entries.length, prev.page ? countsOf(prev.page)[name] || 0 : 0);
      const fresh = entries.length - from;
      html.push(
        `<p class="rv-note">${escapeHtml(plural(count, "entry", "entries"))} when this event was sent. ` +
          (prev.page
            ? `${escapeHtml(fresh ? String(fresh) : "None")} pushed since the previous event on this page (${escapeHtml(prev.page.action)}, ${escapeHtml(moment(prev.page.pageState.at).format("HH:mm:ss.SSS"))}).`
            : "This is the first event captured on this page load, so all of them are listed as new.") +
          (record.truncated ? " This page load reached the size limit, so some entries were not stored." : "") +
          "</p>"
      );
      const gaps = (layer.gaps || []).filter((g) => g < count);
      if (gaps.length) {
        html.push(`<p class="rv-note ps-warn">The page replaced or emptied ${escapeHtml(name)} at entry ${escapeHtml(gaps.map((g) => "#" + (g + 1)).join(", "))}; what it held then was listed again.</p>`);
      }
      const row = (entry, i, isNew, open) =>
        `<details class="ps-entry${isNew ? " ps-entry-new" : ""}"${open ? " open" : ""}><summary><span class="ps-index">#${i + 1}</span> ${escapeHtml(entryLabel(entry))}${isNew ? changedBadge("new") : ""}</summary>${jsonMount(entry)}</details>`;
      // Newest first: the entries just before the event are the ones that explain it.
      const newRows = [];
      for (let i = entries.length - 1; i >= from; i--) newRows.push(row(entries[i], i, true, newRows.length < MAX_OPEN_NEW && fresh <= MAX_OPEN_NEW));
      html.push(newRows.join(""));
      if (from > 0) {
        const first = Math.max(0, from - MAX_EARLIER_SHOWN);
        const older = [];
        for (let i = from - 1; i >= first; i--) older.push(row(entries[i], i, false, false));
        html.push(
          `<details class="ps-earlier"><summary>${escapeHtml(plural(from, "earlier entry", "earlier entries"))}</summary>` +
            older.join("") +
            (first > 0 ? `<p class="rv-note">The ${escapeHtml(first)} oldest are in Copy JSON.</p>` : "") +
            "</details>"
        );
      }
    });

    /* Data layers that are objects */
    if (parts.layers) {
      const objects = snapValue(stored, parts.layers);
      const change = changeOf("layers", (before, key) => (before && typeof before === "object" ? before[key] : undefined));
      if (objects && typeof objects === "object") {
        Object.keys(objects).forEach((name) => {
          html.push(`<div class="rv-h ps-name">${escapeHtml(name)}${changedBadge(change(name, objects[name]))}</div>` + jsonMount(objects[name]));
        });
      } else {
        html.push('<div class="rv-h">Data layer</div><p class="rv-note">The snapshot is no longer in storage.</p>');
      }
    }
    if (ps.missing && ps.missing.length) {
      html.push(`<p class="rv-note ps-warn">Not found on the page when the event was sent: ${escapeHtml(ps.missing.join(", "))}.</p>`);
    }

    /* SDK state */
    if (parts.sdk) {
      const sdk = snapValue(stored, parts.sdk);
      html.push(`<div class="rv-h">SDK state${sectionState("sdk")}</div>`);
      if (!sdk || typeof sdk !== "object") {
        html.push('<p class="rv-note">The snapshot is no longer in storage.</p>');
      } else if (sdk.truncated) {
        html.push(`<p class="rv-note">Too large to store (${escapeHtml(Math.round(sdk.chars / 1024))} KB).</p>`);
      } else {
        const change = changeOf("sdk", (before, key) => {
          const [g, k] = key;
          return before && before[g] && typeof before[g] === "object" ? before[g][k] : undefined;
        });
        const found = Object.keys(sdk).filter((g) => sdk[g] && typeof sdk[g] === "object");
        if (!found.length) html.push("<p class=\"rv-note\">The page had no SalesforceInteractions, Evergage or _etmc object when the event was sent.</p>");
        found.forEach((g) => {
          const rows = Object.keys(sdk[g]).map(
            (k) => `<tr><td class="rv-mono">${escapeHtml(g + "." + k)}${changedBadge(change([g, k], sdk[g][k]))}</td><td>${valueCell(sdk[g][k])}</td></tr>`
          );
          html.push(rows.length ? `<table class="rv-table ps-table"><tbody>${rows.join("")}</tbody></table>` : `<p class="rv-note">${escapeHtml(g)} is on the page, but none of the functions read here exist on it.</p>`);
        });
      }
    }

    /* Cookies */
    if (parts.cookies || ps.cookieNote) {
      const snap = snapValue(stored, parts.cookies);
      html.push(`<div class="rv-h">Cookies${parts.cookies ? sectionState("cookies") : ""}</div>`);
      if (ps.cookieNote) {
        html.push(`<p class="rv-note ps-warn">${escapeHtml(ps.cookieNote)}</p>`);
      } else if (!snap || !Array.isArray(snap.cookies)) {
        html.push('<p class="rv-note">The snapshot is no longer in storage.</p>');
      } else {
        const idOf = (c) => c.name + "\n" + c.domain + "\n" + c.path;
        const change = changeOf("cookies", (before, key) => {
          const old = before && Array.isArray(before.cookies) ? before.cookies.find((c) => idOf(c) === key) : null;
          return old ? old.value : undefined;
        });
        const before = snapValue(stored, prevParts.cookies !== parts.cookies ? prevParts.cookies : "");
        const gone =
          before && Array.isArray(before.cookies) ? before.cookies.filter((b) => !snap.cookies.some((c) => idOf(c) === idOf(b))).map((b) => b.name) : [];
        html.push(
          `<p class="rv-note">${escapeHtml(snap.mode === "all" ? "Every cookie the page gets" : "The SDK cookies (_evga_ for Personalization, _sfid_ for Data Cloud)")}, ` +
            `HttpOnly ones included: ${escapeHtml(plural(snap.cookies.length, "cookie"))}. Expiry is as first seen with these values.` +
            (gone.length ? ` Gone since the previous event: ${escapeHtml(gone.join(", "))}.` : "") +
            "</p>"
        );
        if (snap.cookies.length) {
          html.push(
            '<table class="rv-table ps-table"><thead><tr><th>Name</th><th>Value</th><th>Domain</th><th>Expires</th></tr></thead><tbody>' +
              snap.cookies
                .map((c) => {
                  const flags = [c.httpOnly ? "HttpOnly" : "", c.secure ? "Secure" : "", c.sameSite && c.sameSite !== "unspecified" ? "SameSite " + c.sameSite : ""].filter(Boolean).join(", ");
                  return (
                    `<tr><td class="rv-mono">${escapeHtml(c.name)}${c.sdk ? ' <span class="badge badge-accent ps-mark">SDK</span>' : ""}${changedBadge(change(idOf(c), c.value))}</td>` +
                    `<td class="rv-mono ps-cookie-value">${escapeHtml(c.value)}</td>` +
                    `<td title="${escapeHtml("Path " + c.path + (flags ? " · " + flags : ""))}">${escapeHtml(c.domain)}</td>` +
                    `<td class="rv-nowrap">${c.expires ? escapeHtml(moment(c.expires).format("YYYY-MM-DD HH:mm")) : "session"}</td></tr>`
                  );
                })
                .join("") +
              "</tbody></table>"
          );
        }
      }
    }

    /* Watches */
    if (parts.watches) {
      const watches = snapValue(stored, parts.watches);
      html.push(`<div class="rv-h">Watches${sectionState("watches")}</div>`);
      if (!Array.isArray(watches)) {
        html.push('<p class="rv-note">The snapshot is no longer in storage.</p>');
      } else {
        const change = changeOf("watches", (before, key) => {
          const old = Array.isArray(before) ? before.find((w) => w.path === key) : null;
          return old ? (old.error ? { error: old.error } : old.value) : undefined;
        });
        html.push(
          '<table class="rv-table ps-table"><tbody>' +
            watches
              .map(
                (w) =>
                  `<tr><td class="rv-mono">${escapeHtml(w.path)}${changedBadge(change(w.path, w.error ? { error: w.error } : w.value))}</td>` +
                  `<td>${w.error ? `<span class="ps-warn">${escapeHtml(w.error)}</span>` : valueCell(w.value)}</td></tr>`
              )
              .join("") +
            "</tbody></table>"
        );
      }
    }

    if (html.length < 2) html.push('<p class="rv-note">Nothing was captured for this event.</p>');
    mount.innerHTML = html.join("");

    // JSON viewers are built when their row is opened: a data layer can hold hundreds.
    mount.querySelectorAll("[data-ps-json]").forEach((el) => {
      const fill = () => {
        if (el.dataset.done) return;
        el.dataset.done = "1";
        showJson(el, jsons[Number(el.getAttribute("data-ps-json"))]);
      };
      const box = el.closest("details");
      if (!box || box.open) fill();
      else box.addEventListener("toggle", () => box.open && fill());
    });

    mount.querySelectorAll("[data-ps-shot]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const blob = await (await fetch(shot.dataUrl)).blob();
        const url = URL.createObjectURL(blob);
        if (btn.getAttribute("data-ps-shot") === "download") {
          const a = document.createElement("a");
          a.href = url;
          a.download = "mcp-screenshot-" + moment(shot.at).format("YYYYMMDD-HHmmss") + ".jpg";
          document.body.appendChild(a);
          a.click();
          a.remove();
        } else {
          window.open(url, "_blank", "noopener");
        }
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      })
    );
    return ps;
  }

  root.McpPageStateView = { has, badge, previous, load, render };
})(typeof self !== "undefined" ? self : this);
