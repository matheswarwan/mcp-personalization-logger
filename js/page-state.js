/*
 * Page state: what the page held when an event was sent. On by default (data layer, SDK
 * state, SDK cookies, screenshot); each part has its own switch (Tools > Page state capture).
 * - Data layer: window.dataLayer (or other names). An array is kept once per page load
 *   (__mcp_dl__<page id>) and each event stores how many entries existed when it was sent;
 *   an object (digitalData, utag_data) is kept as a snapshot.
 * - SDK state, cookies, watches: snapshots stored once per distinct value
 *   (__mcp_snap__<time>_<hash>); events point to them.
 * - Screenshot of the visible tab (__mcp_shot__<time>_<id>), taken after a short delay so
 *   the page has painted; the record holds the image, or a note when Chrome took none.
 * The event entry keeps a short summary, entry.pageState:
 *   { at, pageUrl, dl: { key, counts }, parts: { layers, sdk, cookies, watches }, missing,
 *     shot, shotNote, error }
 * Shared by the service worker, the Event Explorer, the popup, Tools and the Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.McpPageState = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  const SETTINGS_KEY = "__mcp_capture__";
  const SNAP_PREFIX = "__mcp_snap__";
  const DL_PREFIX = "__mcp_dl__";
  const SHOT_PREFIX = "__mcp_shot__";

  const MAX_WATCHES = 30;
  const MAX_LAYER_NAMES = 8;
  const MAX_PATH_CHARS = 200;
  const MAX_PATH_STEPS = 12;
  // One page load's data layer record.
  const MAX_RECORD_CHARS = 1500000;
  const MAX_RECORD_ENTRIES = 5000;
  // One snapshot (SDK state, cookies, watches, an object data layer).
  const MAX_SNAP_CHARS = 256 * 1024;
  const NOT_CAPTURED = "(not captured)";
  const NOT_STORED = "(not stored: this page load reached the data layer size limit)";

  const DEFAULT_SETTINGS = {
    dataLayer: { enabled: true, names: ["dataLayer"] },
    sdk: true,
    // "off", "sdk" (_evga_ and _sfid_ only) or "all".
    cookies: "sdk",
    watches: [],
    // delayMs: how long after the request the screenshot is taken (0 to 5000).
    screenshot: { enabled: true, keep: 200, delayMs: 500 },
  };
  const MAX_SHOT_DELAY_MS = 5000;
  // Stored items kept before the oldest are removed (screenshots: settings.screenshot.keep).
  const KEEP = { dl: 300, snap: 1500 };

  /* ---------- Watch paths ---------- */

  /**
   * A watch is a path from window: names joined by dots, [0] or ["key"] indexes, and () to
   * call a function with no arguments. It is parsed here, never evaluated as code.
   * Returns { ok: true, text, steps } or { ok: false, error }.
   * steps: [{ p: "name" } | { i: 0 } | { c: 1 }].
   */
  function parseWatchPath(input) {
    const text = String(input == null ? "" : input).trim().replace(/;+$/, "").trim();
    if (!text) return { ok: false, error: "Empty path." };
    if (text.length > MAX_PATH_CHARS) return { ok: false, error: "The path is longer than " + MAX_PATH_CHARS + " characters." };
    const steps = [];
    let pos = 0;
    const ident = /^[A-Za-z_$][\w$]*/;
    const fail = (why) => ({ ok: false, error: why + " at position " + (pos + 1) + ". Use names, dots, [0], [\"key\"] and ()." });
    const first = ident.exec(text);
    if (!first) return fail("A path starts with a name");
    steps.push({ p: first[0] });
    pos = first[0].length;
    while (pos < text.length) {
      const rest = text.slice(pos);
      let m;
      if ((m = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(rest))) {
        steps.push({ p: m[1] });
      } else if ((m = /^\s*\[\s*(\d{1,9})\s*\]/.exec(rest))) {
        steps.push({ i: Number(m[1]) });
      } else if ((m = /^\s*\[\s*"([^"\\]*)"\s*\]/.exec(rest)) || (m = /^\s*\[\s*'([^'\\]*)'\s*\]/.exec(rest))) {
        steps.push({ p: m[1] });
      } else if ((m = /^\s*\(\s*\)/.exec(rest))) {
        steps.push({ c: 1 });
      } else if (/^\s*\(/.test(rest)) {
        return fail("Functions are called without arguments");
      } else {
        return fail("Unexpected text");
      }
      pos += m[0].length;
    }
    // "window.x" and "x" are the same path.
    while (steps.length > 1 && steps[0].p && /^(window|self|globalThis)$/.test(steps[0].p)) steps.shift();
    if (steps.length > MAX_PATH_STEPS) return { ok: false, error: "The path has more than " + MAX_PATH_STEPS + " parts." };
    return { ok: true, text: pathText(steps), steps };
  }

  function pathText(steps) {
    return steps
      .map((s, n) => {
        if (s.c) return "()";
        if (s.i != null) return "[" + s.i + "]";
        return /^[A-Za-z_$][\w$]*$/.test(s.p) ? (n ? "." : "") + s.p : "[" + JSON.stringify(s.p) + "]";
      })
      .join("");
  }

  /** Lines (or a list) of paths: { paths: [normalized text], errors: [{ line, text, error }] }. */
  function parsePathList(input, options) {
    const lines = Array.isArray(input) ? input : String(input || "").split(/\r?\n/);
    const noCalls = !!(options && options.noCalls);
    const max = (options && options.max) || MAX_WATCHES;
    const paths = [];
    const errors = [];
    lines.forEach((raw, n) => {
      const line = String(raw == null ? "" : raw).trim();
      if (!line) return;
      const parsed = parseWatchPath(line);
      if (!parsed.ok) {
        errors.push({ line: n + 1, text: line, error: parsed.error });
      } else if (noCalls && parsed.steps.some((s) => s.c)) {
        errors.push({ line: n + 1, text: line, error: "A data layer is a variable, not a function call." });
      } else if (paths.length >= max) {
        errors.push({ line: n + 1, text: line, error: "Only the first " + max + " are kept." });
      } else if (!paths.includes(parsed.text)) {
        paths.push(parsed.text);
      }
    });
    return { paths, errors };
  }

  /* ---------- Settings ---------- */

  function mergeSettings(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    const dl = s.dataLayer && typeof s.dataLayer === "object" ? s.dataLayer : {};
    const shot = s.screenshot && typeof s.screenshot === "object" ? s.screenshot : {};
    const names = parsePathList(Array.isArray(dl.names) ? dl.names : [], { noCalls: true, max: MAX_LAYER_NAMES }).paths;
    const keep = Math.round(Number(shot.keep));
    const wait = shot.delayMs === "" || shot.delayMs == null ? NaN : Math.round(Number(shot.delayMs));
    // A switch that was never saved takes its default; a saved one is kept.
    const flag = (value, fallback) => (typeof value === "boolean" ? value : fallback);
    return {
      dataLayer: {
        enabled: flag(dl.enabled, DEFAULT_SETTINGS.dataLayer.enabled),
        names: names.length ? names : DEFAULT_SETTINGS.dataLayer.names.slice(),
      },
      sdk: flag(s.sdk, DEFAULT_SETTINGS.sdk),
      cookies: s.cookies === "off" || s.cookies === "sdk" || s.cookies === "all" ? s.cookies : DEFAULT_SETTINGS.cookies,
      watches: parsePathList(Array.isArray(s.watches) ? s.watches : []).paths,
      screenshot: {
        enabled: flag(shot.enabled, DEFAULT_SETTINGS.screenshot.enabled),
        keep: Number.isFinite(keep) ? Math.min(2000, Math.max(10, keep)) : DEFAULT_SETTINGS.screenshot.keep,
        delayMs: Number.isFinite(wait) ? Math.min(MAX_SHOT_DELAY_MS, Math.max(0, wait)) : DEFAULT_SETTINGS.screenshot.delayMs,
      },
    };
  }

  /** True when the page itself has to be read (data layer, SDK state or watches). */
  function needsPage(s) {
    return !!(s && (s.dataLayer.enabled || s.sdk || s.watches.length));
  }

  function isOn(s) {
    return !!(s && (needsPage(s) || s.cookies !== "off" || s.screenshot.enabled));
  }

  /** The argument for collectPageState: paths already parsed into steps. */
  function pageOptions(s) {
    const steps = (text) => parseWatchPath(text).steps || [];
    return {
      layers: s.dataLayer.enabled ? s.dataLayer.names.map((name) => ({ name, steps: steps(name) })) : [],
      sdk: !!s.sdk,
      watches: s.watches.map((path) => ({ path, steps: steps(path) })),
    };
  }

  /* ---------- Reading the page ---------- */

  /**
   * Runs in the page (MAIN world) through chrome.scripting.executeScript, so it must not use
   * anything from outside its own body. Data layers are read before anything is awaited, so
   * they are as they were when the request was seen.
   * Returns { pageId, url, at, layers, sdk, watches }:
   * - layers: { name, kind: "array", from, total, entries, gap } (only the entries added
   *   since the last read on this page load), { name, kind: "object", value } or
   *   { name, missing: true }.
   * - sdk: { SalesforceInteractions, Evergage, _etmc }, each null when the page has none.
   * - watches: [{ path, value } | { path, error }].
   */
  async function collectPageState(opts) {
    const win = typeof window !== "undefined" ? window : globalThis;
    const MAX_DEPTH = 8;
    const MAX_KEYS = 200;
    const MAX_ITEMS = 300;
    const MAX_STRING = 2000;
    const ENTRY_NODES = 4000;
    const VALUE_NODES = 8000;
    const MAX_NEW_ENTRIES = 500;
    const MAX_ENTRY_CHARS = 150000;
    const MAX_CALL_CHARS = 600000;
    const STATE = "__mcpLoggerPageState";
    let nodes = 0;

    function elementLabel(el) {
      let label = String(el.nodeName || "node").toLowerCase();
      if (el.nodeType !== 1) return "(node " + label + ")";
      if (el.id) label += "#" + String(el.id).slice(0, 60);
      const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
      if (cls.length) label += "." + cls.join(".");
      return "(element <" + label + ">)";
    }
    function plain(value, depth, seen) {
      if (value === null) return null;
      if (value === undefined) return "(undefined)";
      if (--nodes < 0) return "(too large: the rest was not captured)";
      const t = typeof value;
      if (t === "string") return value.length > MAX_STRING ? value.slice(0, MAX_STRING) + "… (" + (value.length - MAX_STRING) + " more characters)" : value;
      if (t === "number") return Number.isFinite(value) ? value : "(" + String(value) + ")";
      if (t === "boolean") return value;
      if (t === "bigint" || t === "symbol") return String(value);
      if (t === "function") return "(function " + (value.name || "anonymous") + ")";
      if (value === win) return "(window)";
      if (typeof value.nodeType === "number" && typeof value.nodeName === "string") {
        return value.nodeType === 9 ? "(document)" : elementLabel(value);
      }
      if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : "(invalid date)";
      if (value instanceof Error) return "(error: " + String(value.message).slice(0, 500) + ")";
      // seen holds the objects on the current path only, so an object reached twice by
      // different paths is shown both times.
      if (seen.has(value)) return "(circular)";
      if (depth >= MAX_DEPTH) return "(nested too deep)";
      seen.add(value);
      try {
        const tag = Object.prototype.toString.call(value);
        if (Array.isArray(value) || tag === "[object Arguments]" || tag === "[object Set]") {
          // gtag() pushes its arguments object, not an array.
          const list = tag === "[object Set]" ? Array.from(value) : Array.prototype.slice.call(value);
          const out = list.slice(0, MAX_ITEMS).map((v) => plain(v, depth + 1, seen));
          if (list.length > MAX_ITEMS) out.push("(" + (list.length - MAX_ITEMS) + " more items not captured)");
          return out;
        }
        const out = {};
        const keys = tag === "[object Map]" ? Array.from(value.keys()) : Object.keys(value);
        for (let n = 0; n < keys.length; n++) {
          if (n >= MAX_KEYS) {
            out["…"] = keys.length - MAX_KEYS + " more keys not captured";
            break;
          }
          const k = keys[n];
          try {
            out[String(k)] = plain(tag === "[object Map]" ? value.get(k) : value[k], depth + 1, seen);
          } catch (e) {
            out[String(k)] = "(could not read: " + String((e && e.message) || e).slice(0, 200) + ")";
          }
        }
        return out;
      } finally {
        seen.delete(value);
      }
    }
    function shown(value, budget) {
      nodes = budget;
      try {
        return plain(value, 0, new WeakSet());
      } catch (e) {
        return "(could not read: " + String((e && e.message) || e).slice(0, 200) + ")";
      }
    }
    function size(value) {
      try {
        return (JSON.stringify(value) || "").length;
      } catch (_) {
        return 0;
      }
    }

    /** Follows parsed steps from window. Throws with a readable reason. */
    function walk(steps) {
      let cur = win;
      let owner;
      let label = "window";
      for (const s of steps) {
        if (s.c) {
          if (typeof cur !== "function") throw new Error(label + " is not a function");
          cur = cur.call(owner);
          owner = undefined;
          label += "()";
          continue;
        }
        if (cur === null || cur === undefined) throw new Error(label + " is " + String(cur));
        owner = cur;
        const key = s.i != null ? s.i : s.p;
        cur = cur[key];
        label = label === "window" && s.p ? s.p : label + (s.i != null ? "[" + s.i + "]" : "." + s.p);
      }
      return cur;
    }
    function settle(value) {
      if (!value || typeof value.then !== "function") return value;
      return Promise.race([
        value,
        new Promise((_, reject) => setTimeout(() => reject(new Error("no answer in 1 s")), 1000)),
      ]);
    }

    let state = win[STATE];
    if (!state || typeof state !== "object" || !state.layers) {
      state = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 10), layers: {} };
      try {
        Object.defineProperty(win, STATE, { value: state, configurable: true });
      } catch (_) {}
    }

    const out = { pageId: state.id, url: String((win.location && win.location.href) || ""), at: Date.now(), layers: [], sdk: null, watches: [] };
    let used = 0;

    // 1. Data layers, before anything else runs.
    for (const layer of (opts && opts.layers) || []) {
      let value;
      try {
        value = walk(layer.steps);
      } catch (_) {
        value = undefined;
      }
      if (value === null || value === undefined) {
        out.layers.push({ name: layer.name, missing: true });
        continue;
      }
      if (!Array.isArray(value)) {
        const v = shown(value, VALUE_NODES);
        used += size(v);
        out.layers.push({ name: layer.name, kind: "object", value: v });
        continue;
      }
      // An array only grows by push, so send what was added since the last read. GTM trims
      // a long data layer from the front; the last entry sent is found again by identity.
      const rec = state.layers[layer.name] || (state.layers[layer.name] = { count: 0, pos: -1, last: undefined });
      let start = 0;
      let gap = false;
      if (rec.pos >= 0) {
        if (rec.pos < value.length && value[rec.pos] === rec.last) {
          start = rec.pos + 1;
        } else {
          const at = value.lastIndexOf(rec.last);
          if (at >= 0) start = at + 1;
          else gap = true; // The array was replaced or emptied: what it holds now is new.
        }
      }
      const fresh = value.slice(start);
      const entries = fresh.map((entry, n) => {
        if (n < fresh.length - MAX_NEW_ENTRIES || used > MAX_CALL_CHARS) return "(not captured: too much was pushed at once)";
        const v = shown(entry, ENTRY_NODES);
        const chars = size(v);
        if (chars > MAX_ENTRY_CHARS) return "(not captured: this entry is " + Math.round(chars / 1024) + " KB)";
        used += chars;
        return v;
      });
      out.layers.push({ name: layer.name, kind: "array", from: rec.count, total: rec.count + fresh.length, entries, gap });
      rec.count += fresh.length;
      rec.pos = value.length - 1;
      rec.last = value.length ? value[value.length - 1] : undefined;
    }

    // 2. Watches and SDK getters: called now, awaited (if they return a promise) after.
    const pending = [];
    for (const w of (opts && opts.watches) || []) {
      const row = { path: w.path };
      out.watches.push(row);
      try {
        pending.push([row, "value", walk(w.steps), null]);
      } catch (e) {
        row.error = String((e && e.message) || e).slice(0, 300);
      }
    }
    if (opts && opts.sdk) {
      out.sdk = { SalesforceInteractions: null, Evergage: null, _etmc: null };
      const getters = {
        SalesforceInteractions: ["getAnonymousId", "getConsents", "getSitemapResult", "getCookieDomain"],
        Evergage: ["getConfig", "getCurrentPage"],
      };
      for (const name of Object.keys(getters)) {
        let obj;
        try {
          obj = win[name];
        } catch (_) {}
        if (!obj || (typeof obj !== "object" && typeof obj !== "function")) continue;
        const read = (out.sdk[name] = {});
        for (const g of getters[name]) {
          let fn;
          try {
            fn = obj[g];
          } catch (_) {}
          if (typeof fn !== "function") continue;
          try {
            pending.push([read, g + "()", fn.call(obj), null]);
          } catch (e) {
            read[g + "()"] = "(threw: " + String((e && e.message) || e).slice(0, 300) + ")";
          }
        }
      }
      // Einstein Web Recommendations keeps its data on window._etmc (before collect.js
      // loads it is the queue of pushes). Data only: no function is called.
      let etmc;
      try {
        etmc = win._etmc;
      } catch (_) {}
      if (etmc && typeof etmc === "object") {
        if (Array.isArray(etmc)) {
          out.sdk._etmc = { "(queued pushes, collect.js not loaded)": shown(etmc, ENTRY_NODES) };
        } else {
          const data = {};
          for (const k of Object.keys(etmc).sort()) {
            let v;
            try {
              v = etmc[k];
            } catch (_) {
              continue;
            }
            if (typeof v !== "function") data[k] = shown(v, ENTRY_NODES);
          }
          out.sdk._etmc = data;
        }
      }
    }
    // Copy what is already known now; only promises wait.
    for (const item of pending) {
      const value = item[2];
      if (value && typeof value.then === "function") continue;
      item[0][item[1]] = shown(value, VALUE_NODES);
      item[3] = true;
    }
    for (const item of pending) {
      if (item[3]) continue;
      try {
        item[0][item[1]] = shown(await settle(item[2]), VALUE_NODES);
      } catch (e) {
        const text = String((e && e.message) || e).slice(0, 300);
        if (item[1] === "value") item[0].error = text;
        else item[0][item[1]] = "(threw: " + text + ")";
      }
    }
    return out;
  }

  /* ---------- Keys ---------- */

  /** FNV-1a twice with different seeds: 16 hex characters, enough to tell snapshots apart. */
  function hash(text) {
    const s = String(text);
    let a = 0x811c9dc5;
    let b = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b ^ c, 0x85ebca6b) ^ (b >>> 13);
    }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  }

  function stamp(at) {
    return Math.max(0, Math.round(Number(at) || 0)).toString(36).padStart(9, "0");
  }

  function snapKey(at, hashText) {
    return SNAP_PREFIX + stamp(at) + "_" + hashText;
  }

  /** The hash part of a snapshot key, or "". */
  function snapHashOf(key) {
    const m = /^__mcp_snap__[0-9a-z]+_([0-9a-f]{16})$/.exec(String(key));
    return m ? m[1] : "";
  }

  function shotKey(at) {
    return SHOT_PREFIX + stamp(at) + "_" + Math.random().toString(36).slice(2, 8);
  }

  /** The page id comes from the page, so it is checked. Returns "" when it is not usable. */
  function dlKey(pageId) {
    const id = String(pageId || "");
    if (!/^[0-9a-z]{8,32}$/.test(id)) return "";
    return DL_PREFIX + id.padStart(17, "0");
  }

  function isStateKey(key) {
    const k = String(key);
    return k.indexOf(SNAP_PREFIX) === 0 || k.indexOf(DL_PREFIX) === 0 || k.indexOf(SHOT_PREFIX) === 0;
  }

  /**
   * Stored page state beyond the limits, oldest first. Keys sort by time (snapshots and
   * screenshots by when they were stored, data layers by when the page loaded).
   * limits: { shot, dl, snap }.
   */
  function pruneKeys(keys, limits) {
    const groups = { shot: [], dl: [], snap: [] };
    (keys || []).forEach((k) => {
      const key = String(k);
      if (key.indexOf(SHOT_PREFIX) === 0) groups.shot.push(key);
      else if (key.indexOf(DL_PREFIX) === 0) groups.dl.push(key);
      else if (key.indexOf(SNAP_PREFIX) === 0) groups.snap.push(key);
    });
    const remove = [];
    Object.keys(groups).forEach((kind) => {
      const max = Math.max(0, Number(limits && limits[kind]) || 0);
      const list = groups[kind].sort();
      if (list.length > max) remove.push(...list.slice(0, list.length - max));
    });
    return remove;
  }

  /* ---------- Storing ---------- */

  function chars(value) {
    try {
      return (JSON.stringify(value) || "").length;
    } catch (_) {
      return 0;
    }
  }

  /**
   * Adds what the page reported (collectPageState's array layers) to a page load's record.
   * Returns { record, changed, counts } where counts is { name: entries when read }.
   * record: { pageId, pageUrl, site, startedAt, updatedAt, chars, truncated, layers: { name: { entries, gaps } } }
   */
  function appendLayers(previous, result, meta) {
    const record =
      previous && typeof previous === "object" && previous.layers
        ? previous
        : { pageId: String(result.pageId || ""), pageUrl: String(result.url || "").slice(0, 2000), site: (meta && meta.site) || "", startedAt: result.at || Date.now(), chars: 0, truncated: false, layers: {} };
    let changed = previous !== record;
    const counts = {};
    (result.layers || []).forEach((layer) => {
      if (!layer || layer.kind !== "array" || typeof layer.name !== "string") return;
      const from = Math.max(0, Math.round(Number(layer.from)) || 0);
      const entries = Array.isArray(layer.entries) ? layer.entries : [];
      counts[layer.name] = from + entries.length;
      const stored = record.layers[layer.name] || (record.layers[layer.name] = { entries: [] });
      // Entries read while the record was not there (page state deleted, storage error).
      while (stored.entries.length < from && stored.entries.length < MAX_RECORD_ENTRIES) {
        stored.entries.push(NOT_CAPTURED);
        changed = true;
      }
      entries.slice(Math.max(0, stored.entries.length - from)).forEach((entry) => {
        if (stored.entries.length >= MAX_RECORD_ENTRIES) {
          record.truncated = true;
          return;
        }
        const n = chars(entry);
        if (record.chars + n > MAX_RECORD_CHARS) {
          stored.entries.push(NOT_STORED);
          record.truncated = true;
        } else {
          stored.entries.push(entry);
          record.chars += n;
        }
        changed = true;
      });
      if (layer.gap && from > 0) {
        stored.gaps = (stored.gaps || []).concat(from).slice(-50);
        changed = true;
      }
    });
    if (changed) record.updatedAt = Date.now();
    return { record, changed, counts };
  }

  /** A snapshot value small enough to store, or a note with the start of it. */
  function capValue(value) {
    let text = "";
    try {
      text = JSON.stringify(value) || "";
    } catch (_) {
      return { truncated: true, chars: 0, preview: "(could not be stored)" };
    }
    if (text.length <= MAX_SNAP_CHARS) return value;
    return { truncated: true, chars: text.length, preview: text.slice(0, 20000) };
  }

  /**
   * Cookies from chrome.cookies.getAll as rows, SDK cookies first. mode "sdk" keeps only
   * _evga_ (Personalization) and _sfid_ (Data Cloud).
   */
  function cookieRows(cookies, mode) {
    const isSdk = (name) => /^_evga_/.test(name) || /^_sfid_/.test(name);
    return (cookies || [])
      .map((c) => ({
        name: String(c.name || ""),
        value: String(c.value == null ? "" : c.value).slice(0, 8192),
        domain: String(c.domain || ""),
        path: String(c.path || "/"),
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: String(c.sameSite || ""),
        expires: c.session || !c.expirationDate ? null : Math.round(c.expirationDate * 1000),
        sdk: isSdk(String(c.name || "")),
      }))
      .filter((c) => mode === "all" || c.sdk)
      .sort((a, b) => Number(b.sdk) - Number(a.sdk) || a.name.localeCompare(b.name) || a.domain.localeCompare(b.domain))
      .slice(0, 300);
  }

  /** What makes two cookie snapshots the same: everything but the expiry, which an SDK renews on every event. */
  function cookieIdentity(rows) {
    return (rows || []).map((c) => [c.name, c.value, c.domain, c.path, c.secure, c.httpOnly, c.sameSite, c.expires == null]);
  }

  /** The stored summary, or null when the entry has none. */
  function summaryOf(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }

  return {
    SETTINGS_KEY,
    SNAP_PREFIX,
    DL_PREFIX,
    SHOT_PREFIX,
    DEFAULT_SETTINGS,
    KEEP,
    MAX_WATCHES,
    MAX_LAYER_NAMES,
    MAX_SNAP_CHARS,
    MAX_SHOT_DELAY_MS,
    NOT_CAPTURED,
    NOT_STORED,
    parseWatchPath,
    parsePathList,
    mergeSettings,
    needsPage,
    isOn,
    pageOptions,
    collectPageState,
    hash,
    snapKey,
    snapHashOf,
    shotKey,
    dlKey,
    isStateKey,
    pruneKeys,
    appendLayers,
    capValue,
    cookieRows,
    cookieIdentity,
    summaryOf,
  };
});
