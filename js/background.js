importScripts("sdk-config.js", "page-tools.js", "einstein.js", "responses.js", "dc-context.js", "page-state.js");

console.log("Background js loaded..");

const CONFIG = {
  RECORD_TIMER: 1.5 * 1000,
};

const delay = (ms) => new Promise((res) => setTimeout(res, ms));

/** Serialize storage writes so concurrent events cannot overwrite each other. */
let storageWriteQueue = Promise.resolve();

/** requestId -> pending event data captured in onBeforeRequest */
const pendingRequests = new Map();

function isEvergageEventRequest(url) {
  return url.indexOf("evergage.com/api2/event/") > -1;
}

function isDataCloudEventRequest(url) {
  return (
    url.indexOf("c360a.salesforce.com/web/events/") > -1 ||
    url.indexOf(".c360a.salesforce.com/web/events/") > -1
  );
}

function isTrackedEventRequest(request) {
  return (
    (request.method === "GET" || request.method === "POST") &&
    typeof request.url === "string" &&
    (isEvergageEventRequest(request.url) ||
      isDataCloudEventRequest(request.url) ||
      McpEinstein.isEinsteinRequest(request.url))
  );
}

function sdkOf(url) {
  if (isDataCloudEventRequest(url)) return "data-cloud";
  if (McpEinstein.isEinsteinRequest(url)) return "einstein";
  return "evergage";
}

function decodeBase64Utf8(encodedString) {
  const binary = atob(encodedString);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function parseEventValue(eventValue) {
  if (eventValue == null) {
    throw new Error("Missing event value");
  }
  // Raw JSON
  try {
    return JSON.parse(eventValue);
  } catch (_) {
    // fall through
  }
  // Base64 JSON (Data Cloud / some Evergage POST bodies)
  try {
    return JSON.parse(decodeBase64Utf8(eventValue));
  } catch (_) {
    // fall through
  }
  // URL-encoded base64
  try {
    return JSON.parse(decodeBase64Utf8(decodeURIComponent(eventValue)));
  } catch (_) {
    throw new Error("Unable to parse event payload value");
  }
}

function extractPayload(request) {
  if (McpEinstein.isEinsteinRequest(request.url)) {
    return McpEinstein.extractPayload(request.url);
  }
  if (request.method === "GET") {
    const url = new URL(request.url);
    // searchParams.get already URL-decodes the value
    const encodedString = url.searchParams.get("event");
    if (!encodedString) {
      throw new Error("Missing event query parameter");
    }
    return parseEventValue(encodedString);
  }

  const formEvent = request.requestBody?.formData?.event?.[0];
  if (formEvent) {
    return parseEventValue(formEvent);
  }

  const rawBytes = request.requestBody?.raw?.[0]?.bytes;
  if (rawBytes) {
    const rawText = new TextDecoder().decode(new Uint8Array(rawBytes));
    try {
      return JSON.parse(rawText);
    } catch (_) {
      const params = new URLSearchParams(rawText);
      const eventValue = params.get("event");
      if (!eventValue) {
        throw new Error("Missing event field in POST body");
      }
      return parseEventValue(eventValue);
    }
  }

  throw new Error("Unable to extract event payload from request");
}

function getWebsiteName(request) {
  if (request.initiator) {
    try {
      return new URL(request.initiator).hostname;
    } catch (_) {
      // fall through
    }
  }
  if (request.documentUrl) {
    try {
      return new URL(request.documentUrl).hostname;
    } catch (_) {
      // fall through
    }
  }
  return "unknown";
}

function buildHostKey(request, websiteName) {
  const url = new URL(request.url);

  if (isDataCloudEventRequest(request.url)) {
    const pathParts = url.pathname.split("/").filter(Boolean);
    // /web/events/<app-id>
    const appId = pathParts[pathParts.length - 1] || "unknown";
    const shortId = appId.length > 12 ? appId.slice(0, 8) : appId;
    return websiteName + " | Data Cloud (app: " + shortId + ")";
  }

  if (McpEinstein.isEinsteinRequest(request.url)) {
    return websiteName + " | " + McpEinstein.hostKeyDetail(request.url);
  }

  const evergageHost = url.hostname.split(".")[0];
  const pathParts = url.pathname.split("/").filter(Boolean);
  const datasetName = pathParts[pathParts.length - 1] || "unknown";
  return websiteName + " | " + evergageHost + " (ds: " + datasetName + ")";
}

function extractEventTime(payload) {
  if (!payload || typeof payload !== "object") return null;

  const normalizeEpoch = (value) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    // Seconds vs milliseconds heuristic
    if (value > 0 && value < 1e11) return value * 1000;
    return value;
  };

  if (Array.isArray(payload.events) && payload.events.length) {
    const times = payload.events
      .map((e) => {
        if (!e) return null;
        if (typeof e.dateTime === "string") {
          const parsed = Date.parse(e.dateTime);
          return Number.isFinite(parsed) ? parsed : null;
        }
        return normalizeEpoch(e.dateTime) || normalizeEpoch(e.time);
      })
      .filter((t) => Number.isFinite(t));
    if (times.length) return Math.max.apply(null, times);
  }

  const sourceTime = normalizeEpoch(payload.source && payload.source.time);
  if (sourceTime != null) return sourceTime;

  const topTime = normalizeEpoch(payload.time);
  if (topTime != null) return topTime;

  if (typeof payload.dateTime === "string") {
    const parsed = Date.parse(payload.dateTime);
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

function saveEvent(request, payload, statusCode, extra) {
  const websiteName = getWebsiteName(request);
  const hostName = buildHostKey(request, websiteName);
  const capturedAt = Date.now();
  const eventTime = extractEventTime(payload) || capturedAt;
  const epocheDate = String(eventTime) + "-" + String(capturedAt);

  const isPayload = {};
  isPayload[epocheDate] = {
    url: request.url,
    payload: payload,
    datetime: capturedAt,
    eventTime: eventTime,
    website: websiteName,
    statusCode: statusCode,
    sdk: sdkOf(request.url),
  };
  if (extra) Object.assign(isPayload[epocheDate], extra);

  storageWriteQueue = storageWriteQueue
    .then(
      () =>
        new Promise((resolve) => {
          // Read and write only this site's list: rewriting all of storage on
          // every event got slower as the log (and saved SDK code) grew.
          chrome.storage.local.get(hostName, function (stored) {
            const list = Array.isArray(stored[hostName]) ? stored[hostName] : [];
            list.push(isPayload);
            chrome.storage.local.set({ [hostName]: list }, async function () {
              try {
                chrome.action.setIcon({
                  path: "../images/activeImg/cloud-48.png",
                });
                await delay(CONFIG.RECORD_TIMER);
                chrome.action.setIcon({ path: "../images/cloud/cloud-48.png" });
              } catch (e) {
                console.warn("Failed to update action icon", e);
              }
              resolve();
            });
          });
        })
    )
    .catch((e) => {
      console.error("Failed to persist event", e);
    });

  // After the event's own write is queued: a response or context that arrived first is
  // written right away, and must find the event row.
  if (isPayload[epocheDate].sdk === "evergage") rememberForResponse(request, hostName, epocheDate, payload);
  if (isPayload[epocheDate].sdk === "data-cloud") rememberDcEvent(request, hostName, epocheDate, payload);
}

function finalizeRequest(requestId, statusCode, redirectUrl) {
  const pending = pendingRequests.get(requestId);
  if (!pending) {
    return;
  }
  pendingRequests.delete(requestId);
  // Page state (when capture is on) was started in onBeforeRequest; the event waits for it.
  const withState = (extra) => {
    if (!pending.pageState) return saveEvent(pending.request, pending.payload, statusCode, extra);
    pending.pageState.then((pageState) =>
      saveEvent(pending.request, pending.payload, statusCode, pageState ? Object.assign({}, extra, { pageState }) : extra)
    );
  };
  if (pending.clickedOn) {
    // A click on a recommendation: keep the page it was clicked on and where it led.
    pending.clickedOn.then((clickedOn) => {
      const click = { clickedOn: clickedOn || pending.request.initiator || "" };
      if (redirectUrl) click.redirectUrl = redirectUrl;
      withState({ click });
    });
    return;
  }
  if (pending.request.sdk === "einstein" && McpEinstein.collectInfo(pending.request.url)) {
    // Keep what _etmc holds on the page when the event was sent (org id, user_info,
    // email job / subscriber ids from an email click). Saved even if the read fails.
    readEtmc(pending.request.tabId, pending.request.frameId).then((etmc) => withState(etmc ? { etmc } : null));
    return;
  }
  withState(null);
}

/* ---------------- Event responses ---------------- */

/**
 * Personalization events logged in the last two minutes, per tab, waiting for the
 * response that js/response-capture.js reads in the page. tabId -> [{ site, entryKey, payload, json, at }]
 */
const RESPONSE_WAIT_MS = 2 * 60 * 1000;
const recentByTab = new Map();
/** Responses that arrived before their event was logged. tabId -> [{ parsed, at }] */
const earlyResponses = new Map();

function pruneResponseMaps() {
  const cutoff = Date.now() - RESPONSE_WAIT_MS;
  for (const [tabId, record] of lastDcByTab) if (record.at < cutoff) lastDcByTab.delete(tabId);
  for (const map of [recentByTab, earlyResponses, recentDcByTab, earlyDcContexts]) {
    for (const [tabId, list] of map) {
      const kept = list.filter((x) => x.at >= cutoff);
      if (kept.length) map.set(tabId, kept);
      else map.delete(tabId);
    }
  }
}

/** The best match for a response among a tab's logged events, removed from the list. */
function takeMatch(list, parsed) {
  let best = -1;
  let bestScore = 0;
  list.forEach((record, i) => {
    const score = McpResponses.matchScore(record.payload, parsed.actionEvent, record.json);
    // Ties go to the oldest event: responses come back in the order the events went out.
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best < 0 ? null : list.splice(best, 1)[0];
}

function rememberForResponse(request, site, entryKey, payload) {
  const tabId = request.tabId;
  if (!(tabId >= 0)) return;
  pruneResponseMaps();
  let json = null;
  try {
    json = JSON.stringify(payload);
  } catch (_) {}
  const record = { site, entryKey, payload, json, at: Date.now() };
  const early = earlyResponses.get(tabId) || [];
  for (let i = 0; i < early.length; i++) {
    if (McpResponses.matchScore(payload, early[i].parsed.actionEvent, json)) {
      const parsed = early.splice(i, 1)[0].parsed;
      saveResponse(record, parsed);
      return;
    }
  }
  const list = recentByTab.get(tabId) || [];
  list.push(record);
  recentByTab.set(tabId, list.slice(-50));
}

function onEventResponse(tabId, text) {
  const parsed = McpResponses.parseMessage(text);
  if (!parsed || !(tabId >= 0)) return;
  pruneResponseMaps();
  const record = takeMatch(recentByTab.get(tabId) || [], parsed);
  if (record) {
    saveResponse(record, parsed);
    return;
  }
  // The response can arrive before webRequest reports the request complete.
  const early = earlyResponses.get(tabId) || [];
  early.push({ parsed, at: Date.now() });
  earlyResponses.set(tabId, early.slice(-20));
}

/**
 * Stores detail (a response or Data Cloud context) under its own key and a short summary
 * on the event entry as entry[field]. build(previous) returns { value, summary } from what
 * is already stored under the key (null the first time).
 */
function saveEventDetail(record, key, field, build) {
  storageWriteQueue = storageWriteQueue
    .then(async () => {
      const stored = await chrome.storage.local.get([record.site, key]);
      const list = Array.isArray(stored[record.site]) ? stored[record.site] : [];
      const row = list.find((r) => r && r[record.entryKey]);
      if (!row) return; // Cleared in the meantime.
      const { value, summary } = build(stored[key] || null);
      row[record.entryKey][field] = Object.assign({ key }, summary);
      await chrome.storage.local.set({
        [key]: Object.assign({ site: record.site, entryKey: record.entryKey, receivedAt: Date.now() }, value),
        [record.site]: list,
      });
    })
    .catch((e) => console.error("Failed to save event " + field, e));
}

function saveResponse(record, parsed) {
  const response = McpResponses.slimResponse(parsed.response);
  saveEventDetail(record, McpResponses.storageKey(record.site, record.entryKey), "response", () => ({
    value: { response },
    summary: McpResponses.summarize(response, record.payload, parsed.size),
  }));
}

/* Data Cloud: the page reports each send's context (matched by eventId) and failed sends. */

/** Data Cloud events logged in the last two minutes, per tab: [{ site, entryKey, payload, at }] */
const recentDcByTab = new Map();
/** Contexts that arrived before their request was logged: tabId -> [{ context, at }] */
const earlyDcContexts = new Map();
/** The latest Data Cloud event logged from each tab, for errors reported after a send. */
const lastDcByTab = new Map();

function rememberDcEvent(request, site, entryKey, payload) {
  const tabId = request.tabId;
  if (!(tabId >= 0)) return;
  pruneResponseMaps();
  const record = { site, entryKey, payload, at: Date.now() };
  lastDcByTab.set(tabId, record);
  const early = earlyDcContexts.get(tabId) || [];
  const i = early.findIndex((x) => McpDcContext.matches(payload, x.context));
  if (i > -1) {
    saveDcContext(record, early.splice(i, 1)[0].context);
    return;
  }
  const list = recentDcByTab.get(tabId) || [];
  list.push(record);
  recentDcByTab.set(tabId, list.slice(-50));
}

function onDcContext(tabId, text) {
  const context = McpDcContext.parseContext(text);
  if (!context || !(tabId >= 0)) return;
  pruneResponseMaps();
  const list = recentDcByTab.get(tabId) || [];
  const i = list.findIndex((r) => McpDcContext.matches(r.payload, context));
  if (i > -1) {
    saveDcContext(list.splice(i, 1)[0], context);
    return;
  }
  const early = earlyDcContexts.get(tabId) || [];
  early.push({ context, at: Date.now() });
  earlyDcContexts.set(tabId, early.slice(-20));
}

function saveDcContext(record, context) {
  saveEventDetail(record, McpDcContext.storageKey(record.site, record.entryKey), "dcContext", (prev) => {
    // A failed send can be reported before the context is stored: keep it.
    let value = context;
    ((prev && prev.context && prev.context.exceptions) || []).forEach((e) => (value = McpDcContext.withException(value, e)));
    return { value: { context: value }, summary: McpDcContext.summarize(value) };
  });
}

/** A failed send: added to the latest Data Cloud event from the tab. */
function onDcException(tabId, text) {
  const exception = McpDcContext.parseException(text);
  if (!exception || !(tabId >= 0)) return;
  pruneResponseMaps();
  const record = lastDcByTab.get(tabId);
  if (!record) return;
  saveEventDetail(record, McpDcContext.storageKey(record.site, record.entryKey), "dcContext", (prev) => {
    const base = (prev && prev.context) || { eventIds: [], actionEvent: null, sitemap: null, config: null, log: [], exceptions: [] };
    const value = McpDcContext.withException(base, exception);
    return { value: { context: value }, summary: McpDcContext.summarize(value) };
  });
}

/** Snapshot of window._etmc in the frame that sent an Einstein collect request, or null. */
async function readEtmc(tabId, frameId) {
  if (!(tabId >= 0)) return null;
  try {
    const run = chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId >= 0 ? frameId : 0] },
      world: "MAIN",
      func: McpEinstein.snapshotEtmc,
    });
    const results = await Promise.race([run, delay(3000).then(() => null)]);
    const value = results && results[0] && results[0].result;
    return value && typeof value === "object" ? value : null;
  } catch (e) {
    return { found: false, error: String((e && e.message) || e) };
  }
}

/* ---------------- Page state (js/page-state.js) ---------------- */

const PAGE_STATE_TIMEOUT_MS = 4000;
// Chrome allows two captureVisibleTab calls a second for the whole extension.
const SHOT_MIN_GAP_MS = 520;
// Events a tab sends while a screenshot is pending, or within a second of it, share it.
const SHOT_SHARE_MS = 1000;
const SHOT_MAX_WIDTH = 1280;
const PRUNE_EVERY = 25;

/** null = not read yet. Read once and refreshed when the settings change. */
let captureSettingsCache = null;
let captureSettingsRead = null;

function captureSettings() {
  if (!captureSettingsRead) {
    captureSettingsRead = chrome.storage.local
      .get(McpPageState.SETTINGS_KEY)
      .then((items) => McpPageState.mergeSettings(items[McpPageState.SETTINGS_KEY]))
      .catch(() => McpPageState.mergeSettings(null))
      .then((settings) => (captureSettingsCache = settings));
  }
  return captureSettingsRead;
}
captureSettings();

/**
 * Starts the capture for a tracked request, or returns null when capture is off (so events
 * are saved as before, without waiting). Resolves to the entry's pageState summary.
 */
function startPageState(request) {
  if (!(request.tabId >= 0)) return null;
  if (captureSettingsCache && !McpPageState.isOn(captureSettingsCache)) return null;
  const req = { tabId: request.tabId, frameId: request.frameId, initiator: request.initiator || "" };
  return captureSettings()
    .then((settings) => (McpPageState.isOn(settings) ? capturePageState(req, settings) : null))
    .catch((e) => {
      console.warn("Page state capture failed", e);
      return null;
    });
}

async function capturePageState(req, settings) {
  const out = { at: Date.now() };
  const tab = chrome.tabs.get(req.tabId).catch(() => null);
  const jobs = [];
  // The screenshot is only scheduled here: it is taken after settings.screenshot.delayMs.
  if (settings.screenshot.enabled) {
    jobs.push(
      takeScreenshot(req.tabId, tab, settings.screenshot.delayMs).then((shot) => {
        if (shot.key) out.shot = shot.key;
        else out.shotNote = shot.note;
      })
    );
  }
  if (McpPageState.needsPage(settings)) jobs.push(readPageState(req, settings, out));
  if (settings.cookies !== "off") jobs.push(readCookies(req, settings, tab, out));
  await Promise.race([Promise.allSettled(jobs), delay(PAGE_STATE_TIMEOUT_MS)]);
  prunePageStateSometimes(settings);
  // A copy: a part that answers after the timeout must not change a saved entry.
  return JSON.parse(JSON.stringify(out));
}

/** Data layers, SDK state and watches, read in the frame that sent the request. */
async function readPageState(req, settings, out) {
  let result = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: req.tabId, frameIds: [req.frameId >= 0 ? req.frameId : 0] },
      world: "MAIN",
      // Without this Chrome waits for the page to finish loading, and the page has moved on.
      injectImmediately: true,
      func: McpPageState.collectPageState,
      args: [McpPageState.pageOptions(settings)],
    });
    result = results && results[0] && results[0].result;
  } catch (e) {
    out.error = "The page could not be read: " + String((e && e.message) || e).slice(0, 300);
    return;
  }
  if (!result || typeof result !== "object") {
    out.error = "The page could not be read.";
    return;
  }
  out.pageUrl = String(result.url || "").slice(0, 2000);
  const layers = Array.isArray(result.layers) ? result.layers.filter((l) => l && typeof l.name === "string") : [];
  const missing = layers.filter((l) => l.missing).map((l) => l.name);
  if (missing.length) out.missing = missing;
  const parts = {};
  const saves = [];
  const save = (part, value, identity) =>
    saves.push(saveSnap(part, value, identity).then((key) => key && (parts[part] = key)));

  const dlKey = McpPageState.dlKey(result.pageId);
  if (dlKey && layers.some((l) => l.kind === "array")) {
    // The counts come from the page, so the event has them even if the write is still queued.
    out.dl = { key: dlKey, counts: McpPageState.appendLayers(null, result).counts };
    storageWriteQueue = storageWriteQueue
      .then(async () => {
        const stored = (await chrome.storage.local.get(dlKey))[dlKey];
        const next = McpPageState.appendLayers(stored, result);
        if (next.changed) await chrome.storage.local.set({ [dlKey]: next.record });
      })
      .catch((e) => console.error("Failed to store the data layer", e));
  }
  const objects = layers.filter((l) => l.kind === "object");
  if (objects.length) {
    const value = {};
    objects.forEach((l) => (value[l.name] = l.value));
    save("layers", value);
  }
  if (result.sdk && typeof result.sdk === "object") save("sdk", result.sdk);
  if (Array.isArray(result.watches) && result.watches.length) save("watches", result.watches);
  await Promise.all(saves);
  if (Object.keys(parts).length) out.parts = Object.assign(out.parts || {}, parts);
}

/** Cookies the page gets (HttpOnly ones included), from the cookie store. */
async function readCookies(req, settings, tabPromise, out) {
  try {
    const tab = await tabPromise;
    let origin = "";
    try {
      origin = new URL(req.initiator).origin;
    } catch (_) {}
    // The tab's page when it is the one that sent the request; else the frame's origin.
    const tabUrl = (tab && tab.url) || "";
    const url = origin && tabUrl.indexOf(origin + "/") !== 0 ? origin + "/" : tabUrl.split("#")[0];
    if (!/^https?:/.test(url)) return;
    const rows = McpPageState.cookieRows(await chrome.cookies.getAll({ url }), settings.cookies);
    const key = await saveSnap("cookies", { mode: settings.cookies, url, cookies: rows }, [settings.cookies, McpPageState.cookieIdentity(rows)]);
    if (key) out.parts = Object.assign(out.parts || {}, { cookies: key });
  } catch (e) {
    out.cookieNote = "Cookies could not be read: " + String((e && e.message) || e).slice(0, 200);
  }
}

/** hash -> storage key of the snapshots already stored. Read from storage once per worker start. */
let snapIndex = null;

function loadSnapIndex() {
  if (!snapIndex) {
    snapIndex = (async () => {
      const index = new Map();
      try {
        if (typeof chrome.storage.local.getKeys === "function") {
          (await chrome.storage.local.getKeys()).forEach((key) => {
            const hash = McpPageState.snapHashOf(key);
            if (hash) index.set(hash, key);
          });
        }
      } catch (_) {}
      return index;
    })();
  }
  return snapIndex;
}

/**
 * Stores a snapshot once per distinct value and returns its key. identity (optional) is
 * what makes two snapshots the same, when that is less than the whole value.
 */
async function saveSnap(part, value, identity) {
  try {
    const hash = McpPageState.hash(part + "\n" + JSON.stringify(identity === undefined ? value : identity));
    const index = await loadSnapIndex();
    if (index.has(hash)) return index.get(hash);
    const at = Date.now();
    const key = McpPageState.snapKey(at, hash);
    index.set(hash, key);
    await chrome.storage.local.set({ [key]: { part, at, value: McpPageState.capValue(value) } });
    return key;
  } catch (e) {
    console.error("Failed to store a page state snapshot", e);
    return "";
  }
}

/** tabId -> { key, takenAt } of the tab's latest screenshot (takenAt 0 while it is pending). */
const shotByTab = new Map();
let lastShotAt = 0;
/** Screenshots are taken one at a time, SHOT_MIN_GAP_MS apart. */
let shotQueue = Promise.resolve();

/**
 * Resolves at once to { key } or { note }: the event is saved without waiting, and the
 * image (or a note saying why there is none) is stored under the key after the delay.
 */
async function takeScreenshot(tabId, tabPromise, delayMs) {
  const tab = await tabPromise;
  if (!tab) return { note: "No screenshot: the tab was gone." };
  if (!tab.active) return { note: "No screenshot: the tab was in the background. Chrome can only capture the tab that is showing." };
  const now = Date.now();
  const recent = shotByTab.get(tabId);
  if (recent && (!recent.takenAt || now - recent.takenAt < SHOT_SHARE_MS)) return { key: recent.key };
  const entry = { key: McpPageState.shotKey(now), takenAt: 0 };
  shotByTab.set(tabId, entry);
  if (shotByTab.size > 200) shotByTab.delete(shotByTab.keys().next().value);
  storeScreenshot(tabId, entry, now, delayMs, String(tab.url || ""));
  return { key: entry.key };
}

async function storeScreenshot(tabId, entry, requestedAt, delayMs, urlAtRequest) {
  const record = { at: requestedAt, requestedAt, delayMs, urlAtRequest: urlAtRequest.slice(0, 2000) };
  try {
    if (delayMs > 0) await delay(delayMs);
    const job = shotQueue.then(async () => {
      const wait = lastShotAt + SHOT_MIN_GAP_MS - Date.now();
      if (wait > 0) await delay(wait);
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active) throw new Error("the tab went to the background before it was taken.");
      const capture = () => chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 80 });
      let captured;
      try {
        captured = await capture();
      } catch (_) {
        // Chrome refuses while the page has not painted yet ("image readback failed"):
        // try once more.
        await delay(300);
        captured = await capture();
      } finally {
        lastShotAt = Date.now();
      }
      return { captured, at: Date.now(), pageUrl: String(tab.url || "").slice(0, 2000) };
    });
    shotQueue = job.catch(() => {});
    const shot = await job;
    entry.takenAt = shot.at;
    const image = await shrinkScreenshot(shot.captured);
    Object.assign(record, { at: shot.at, pageUrl: shot.pageUrl, width: image.width, height: image.height, dataUrl: image.dataUrl });
  } catch (e) {
    entry.takenAt = entry.takenAt || Date.now();
    record.note = "No screenshot: " + String((e && e.message) || e).slice(0, 200);
  }
  try {
    await chrome.storage.local.set({ [entry.key]: record });
  } catch (e) {
    console.error("Failed to store a screenshot", e);
  }
}

/** At most 1280 px wide, JPEG: about 80 to 150 KB for a desktop viewport. */
async function shrinkScreenshot(dataUrl) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const scale = Math.min(1, SHOT_MAX_WIDTH / bitmap.width);
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.6 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { width, height, dataUrl: "data:image/jpeg;base64," + btoa(binary) };
}

let capturesSincePrune = PRUNE_EVERY;

/** Removes the oldest stored page state beyond the limits, every few captures. */
function prunePageStateSometimes(settings) {
  if (++capturesSincePrune < PRUNE_EVERY || typeof chrome.storage.local.getKeys !== "function") return;
  capturesSincePrune = 0;
  chrome.storage.local
    .getKeys()
    .then(async (keys) => {
      const remove = McpPageState.pruneKeys(keys, {
        shot: settings.screenshot.keep,
        dl: McpPageState.KEEP.dl,
        snap: McpPageState.KEEP.snap,
      });
      if (!remove.length) return;
      await chrome.storage.local.remove(remove);
      const index = await loadSnapIndex();
      remove.forEach((key) => index.delete(McpPageState.snapHashOf(key)));
    })
    .catch((e) => console.warn("Could not prune page state", e));
}

function forgetPageStateCaches() {
  snapIndex = null;
  shotByTab.clear();
}

/** How much page state is stored: { shots, pages, snaps, bytes }. */
async function pageStateUsage() {
  const local = chrome.storage.local;
  const all = typeof local.getKeys === "function" ? await local.getKeys() : Object.keys(await local.get(null));
  const keys = all.filter(McpPageState.isStateKey);
  return {
    shots: keys.filter((k) => k.indexOf(McpPageState.SHOT_PREFIX) === 0).length,
    pages: keys.filter((k) => k.indexOf(McpPageState.DL_PREFIX) === 0).length,
    snaps: keys.filter((k) => k.indexOf(McpPageState.SNAP_PREFIX) === 0).length,
    bytes: keys.length ? await local.getBytesInUse(keys) : 0,
  };
}

/** Deletes every stored data layer, snapshot and screenshot. Events keep their short summary. */
async function clearPageState() {
  const local = chrome.storage.local;
  const all = typeof local.getKeys === "function" ? await local.getKeys() : Object.keys(await local.get(null));
  const keys = all.filter(McpPageState.isStateKey);
  if (keys.length) await local.remove(keys);
  forgetPageStateCaches();
  return { removed: keys.length };
}

chrome.webRequest.onBeforeRequest.addListener(
  function (request) {
    if (!isTrackedEventRequest(request)) {
      return;
    }
    try {
      const payload = extractPayload(request);
      pendingRequests.set(request.requestId, {
        request: {
          url: request.url,
          method: request.method,
          initiator: request.initiator,
          documentUrl: request.documentUrl,
          tabId: request.tabId,
          frameId: request.frameId,
          sdk: sdkOf(request.url),
        },
        payload: payload,
        // Einstein recommendation click: a navigation, so the tab still shows the page clicked on.
        clickedOn: McpEinstein.clickInfo(request.url) ? clickedOnPage(request) : null,
        // Null unless page state capture is on (Tools). Started now, while the page is
        // still as it was when the event was sent.
        pageState: startPageState(request),
      });
    } catch (e) {
      console.error("Failed to parse tracked event request", request.url, e);
    }
  },
  { urls: ["<all_urls>"] },
  ["requestBody"]
);

/** The page a recommendation was clicked on: the tab's URL before the navigation commits. */
function clickedOnPage(request) {
  if (!(request.tabId >= 0) || request.type !== "main_frame") return Promise.resolve(request.documentUrl || "");
  return chrome.tabs
    .get(request.tabId)
    .then((tab) => {
      const url = (tab && (tab.url || tab.pendingUrl)) || "";
      // A link opened in a new tab has no earlier page there.
      return /^https?:/.test(url) && !McpEinstein.clickInfo(url) ? url : "";
    })
    .catch(() => "");
}

// A recommendation click redirects to the item, so it never reaches onCompleted with its own URL.
chrome.webRequest.onBeforeRedirect.addListener(
  function (request) {
    if (request.method !== "GET" || !McpEinstein.clickInfo(request.url)) return;
    finalizeRequest(request.requestId, request.statusCode, request.redirectUrl);
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onCompleted.addListener(
  function (request) {
    if (!isTrackedEventRequest(request)) {
      return;
    }
    finalizeRequest(request.requestId, request.statusCode);
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onErrorOccurred.addListener(
  function (request) {
    if (!isTrackedEventRequest(request)) {
      return;
    }
    // Still record the attempt; statusCode null marks transport failure in UI.
    finalizeRequest(request.requestId, null);
  },
  { urls: ["<all_urls>"] }
);

/* ---------------- SDK Force URL + Local Edit ---------------- */

/**
 * Redirect to an http URL that is not on localhost: fetch it now and keep
 * the code, so the redirect can serve it as a data: URL (see sdk-config.js).
 */
async function withFetchedSdk(settings) {
  const url = String(settings.forceSdk.url || "").trim();
  if (!settings.forceSdk.enabled || !needsFetchedSdk(url)) {
    settings.forceSdk.fetched = null;
    return settings;
  }
  const normalized = new URL(url).toString();
  const fetched = { url: normalized, code: "", bytes: 0, at: Date.now(), error: "" };
  try {
    const res = await fetch(normalized, { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status + " fetching " + normalized);
    const code = await res.text();
    if (code.length > MAX_FETCHED_SDK_CHARS) {
      throw new Error(
        "The file is " + Math.round(code.length / 1024) + " KB, too large to serve this way (limit " +
          Math.round(MAX_FETCHED_SDK_CHARS / 1024) + " KB)."
      );
    }
    fetched.code = code;
    fetched.bytes = code.length;
  } catch (err) {
    fetched.error = String(err && err.message ? err.message : err);
  }
  settings.forceSdk.fetched = fetched;
  return settings;
}

/** What SDK Tools does on this page, for the content script's console notes. */
function pageSdkStatus(settings, hostname) {
  const local = settings.localEdit;
  const force = settings.forceSdk;
  const mode = local.enabled && local.edited ? "edit" : force.enabled && force.url ? "redirect" : "off";
  if (mode === "off") return { mode: "off" };
  // On, but not here: the content script notes it if the page loads the SDK.
  if (!siteMatches(settings.sites, hostname)) return { mode: "off", unlisted: mode };
  const injectWhenMissing = settings.injectWhenMissing !== false;
  if (mode === "edit") {
    return {
      mode,
      injectWhenMissing,
      servedBy: editServedByRedirect(settings) ? "redirect" : "inject",
      id: sdkFingerprint(local.edited),
      savedAt: local.savedAt || null,
    };
  }
  const fetched = needsFetchedSdk(force.url) ? force.fetched : null;
  return {
    mode,
    injectWhenMissing,
    url: force.url,
    servedBy: fetched ? "fetched" : "redirect",
    fetchError: fetched && fetched.error ? fetched.error : "",
    id: fetched && fetched.code ? sdkFingerprint(fetched.code) : "",
  };
}

/* Page diagnostics: what SDK Tools did on recent page loads, for Feedback. */
const MCP_DIAG_KEY = "__mcp_diag__";
const MAX_DIAG_REPORTS = 15;
let diagWrite = Promise.resolve();

function saveDiagReport(report, tab) {
  // Serialize writes: a page can send several updates in quick succession.
  diagWrite = diagWrite.then(async () => {
    const items = await chrome.storage.local.get(MCP_DIAG_KEY);
    const list = Array.isArray(items[MCP_DIAG_KEY]) ? items[MCP_DIAG_KEY] : [];
    const entry = { ...report, tabId: tab ? tab.id : null, receivedAt: Date.now() };
    const i = list.findIndex((r) => r.reportId === report.reportId);
    if (i >= 0) list[i] = entry;
    else list.unshift(entry);
    await chrome.storage.local.set({ [MCP_DIAG_KEY]: list.slice(0, MAX_DIAG_REPORTS) });
  }).catch((e) => console.warn("Could not save page diagnostics", e));
  return diagWrite;
}

async function injectLocalSdk(tabId, pageUrl) {
  const settings = await readMcpSettings();
  let hostname = "";
  try {
    hostname = new URL(pageUrl || "").hostname;
  } catch (_) {}
  const status = pageSdkStatus(settings, hostname);
  if (status.mode !== "edit" || status.servedBy !== "inject") {
    // Off, not a listed site, Redirect, or the SDK request is redirected to
    // the edited code.
    return { injected: false, status };
  }

  const code = withSdkBanner(settings.localEdit.edited, {
    mode: "edit",
    savedAt: settings.localEdit.savedAt,
  });
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (sdkCode, meta) => {
      try {
        if (window.__MCP_LOCAL_SDK_INJECTED__) {
          return;
        }
        window.__MCP_LOCAL_SDK_INJECTED__ = true;
        window.__MCP_LOCAL_SDK_META__ = meta;
        // eval is subject to the page CSP; the CSP header is removed on the
        // listed sites while Edit is on (see buildSdkDnrRules).
        (0, eval)(sdkCode);
      } catch (err) {
        console.error("[MCP Logger] Local Edit SDK injection failed", err);
        window.__MCP_LOCAL_SDK_ERROR__ = String(err && err.message ? err.message : err);
      }
    },
    args: [
      code,
      {
        fileName: settings.localEdit.fileName || "local-edit.js",
        sourceUrl: settings.localEdit.sourceUrl || "",
        updatedAt: settings.localEdit.updatedAt || null,
      },
    ],
  });

  return { injected: true, status };
}

/**
 * The page on a listed site has not loaded the SDK by DOMContentLoaded:
 * inject it (the replacement URL as a script tag, or the edited or fetched
 * code), and block the page's own SDK in this tab so a late tag does not run
 * a second copy.
 */
async function injectMissingSdk(tabId, frameId, pageUrl) {
  const settings = await readMcpSettings();
  let hostname = "";
  try {
    hostname = new URL(pageUrl || "").hostname;
  } catch (_) {}
  const status = pageSdkStatus(settings, hostname);
  if (status.mode === "off" || !status.injectWhenMissing || status.servedBy === "inject") {
    return { injected: false, status };
  }

  let src = "";
  let code = "";
  if (status.mode === "edit") {
    code = withSdkBanner(settings.localEdit.edited, { mode: "edit", savedAt: settings.localEdit.savedAt });
  } else if (status.servedBy === "fetched") {
    const fetched = settings.forceSdk.fetched;
    if (!fetched || !fetched.code) return { injected: false, status, error: status.fetchError || "not fetched" };
    code = withSdkBanner(fetched.code, { mode: "redirect", url: status.url, savedAt: fetched.at });
  } else {
    src = new URL(String(status.url).trim()).toString();
  }

  await updateTabBlock(tabId, true);
  const out = await runSdkInPage(tabId, frameId, src, code);
  return { injected: !!out.ok, skipped: !!out.skipped, error: out.error || "", src, status };
}

/**
 * Add the SDK to the page's MAIN world once: a script tag for an address, or eval for code.
 * Used by SDK Tools (pages that don't load the SDK) and by "Inject SDK & open page".
 */
async function runSdkInPage(tabId, frameId, src, code) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId || 0] },
    world: "MAIN",
    injectImmediately: true,
    func: (scriptSrc, sdkCode) => {
      if (window.__MCP_SDK_TOOLS_INJECTED__) return { skipped: true };
      window.__MCP_SDK_TOOLS_INJECTED__ = true;
      if (scriptSrc) {
        const s = document.createElement("script");
        s.src = scriptSrc;
        s.setAttribute("data-mcp-sdk-tools-injected", "");
        // Keep the order of a parser-inserted tag relative to later injections.
        s.async = false;
        (document.head || document.documentElement).appendChild(s);
        return { ok: true };
      }
      try {
        // eval is subject to the page CSP; the CSP header is removed on the
        // listed sites while a tool is on (see buildSdkDnrRules).
        (0, eval)(sdkCode);
        return { ok: true };
      } catch (err) {
        console.error("[MCP Logger] SDK Tools could not run the injected SDK", err);
        return { error: String(err && err.message ? err.message : err) };
      }
    },
    args: [src || "", code || ""],
  });
  return (result && result.result) || {};
}

/* ---------------- Tools page: open a page with the SDK ---------------- */

// Tabs opened with "Inject SDK & open page": { [tabId]: { src, host, url, at } } in session
// storage (it outlives a service worker restart, not a browser restart, like the DNR rules).
const OPEN_SDK_KEY = "__mcp_open_sdk__";
let openSdkWrite = Promise.resolve();

async function readOpenSdkTabs() {
  const items = await chrome.storage.session.get(OPEN_SDK_KEY);
  return items[OPEN_SDK_KEY] && typeof items[OPEN_SDK_KEY] === "object" ? items[OPEN_SDK_KEY] : {};
}

/** Change the registry with fn(tabs) and rebuild the rules. Runs in order. */
function updateOpenSdkTabs(fn) {
  const run = openSdkWrite.then(async () => {
    const tabs = await readOpenSdkTabs();
    if (fn(tabs) === false) return tabs;
    await chrome.storage.session.set({ [OPEN_SDK_KEY]: tabs });
    const entries = Object.keys(tabs).map((id) => ({ tabId: Number(id), src: tabs[id].src, host: tabs[id].host }));
    await chrome.declarativeNetRequest.updateSessionRules(McpPageTools.buildOpenSdkRules(entries, SDK_SCRIPT_REGEXES));
    return tabs;
  });
  openSdkWrite = run.catch((e) => console.warn("Could not update the open-with-SDK tabs", e));
  return run;
}

async function openWithSdk(pageUrl, sdkUrl) {
  const url = McpPageTools.normalizePageUrl(pageUrl);
  const src = McpPageTools.normalizeSdkUrl(sdkUrl);
  // Register the tab and its rules before the page starts loading.
  const tab = await chrome.tabs.create({ url: "about:blank", active: true });
  await updateOpenSdkTabs((tabs) => {
    tabs[tab.id] = { src, host: new URL(url).hostname, url, at: Date.now() };
  });
  await chrome.tabs.update(tab.id, { url });
  return { tabId: tab.id, url, src };
}

function forgetOpenSdkTab(tabId) {
  return updateOpenSdkTabs((tabs) => {
    if (!tabs[tabId]) return false;
    delete tabs[tabId];
  });
}

/** The tab's open-with-SDK entry when its page is still on the same site. */
async function openSdkFor(tabId, pageUrl) {
  if (typeof tabId !== "number") return null;
  const entry = (await readOpenSdkTabs())[tabId];
  return entry && McpPageTools.sameSite(entry.host, pageUrl) ? entry : null;
}

/* ---------------- Tools page: SDK info and cookies ---------------- */

async function tabPage(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = new URL(tab.url || "");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("This tab is not a web page.");
  return { tab, url };
}

async function sdkInfo(tabId) {
  await tabPage(tabId);
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: McpPageTools.collectSdkInfo,
    args: [McpPageTools.DOCUMENTED_GETTERS],
  });
  return result && result.result;
}

async function siteCookies(tabId) {
  const { url } = await tabPage(tabId);
  // Every cookie the page gets, including ones set on a parent domain (.example.com).
  const cookies = await chrome.cookies.getAll({ url: url.origin + "/" });
  return {
    origin: url.origin,
    cookies: cookies
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        expires: c.session ? null : Math.round((c.expirationDate || 0) * 1000),
        storeId: c.storeId,
        sdk: McpPageTools.isSdkCookie(c.name),
      }))
      .sort((a, b) => Number(b.sdk) - Number(a.sdk) || a.name.localeCompare(b.name)),
  };
}

/**
 * scope "sdk": the SDK's own cookies (a new anonymous visitor next load).
 * scope "all": every cookie the page gets, plus its localStorage and sessionStorage.
 */
async function clearSiteData(tabId, scope, reload) {
  const { cookies } = await siteCookies(tabId);
  const targets = scope === "all" ? cookies : cookies.filter((c) => c.sdk);
  let removed = 0;
  for (const c of targets) {
    const done = await chrome.cookies.remove({ url: McpPageTools.cookieRemoveUrl(c), name: c.name, storeId: c.storeId });
    if (done) removed++;
  }
  let storage = null;
  if (scope === "all") {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const n = localStorage.length + sessionStorage.length;
        localStorage.clear();
        sessionStorage.clear();
        return n;
      },
    });
    storage = result ? result.result : null;
  }
  if (reload) await chrome.tabs.reload(tabId, { bypassCache: true });
  return { removed, found: targets.length, storage };
}

let tabBlockWrite = Promise.resolve();

/** Add a tab to, or take it off, the per-tab SDK block. Writes run in order. */
function updateTabBlock(tabId, blocked) {
  const run = tabBlockWrite.then(async () => {
    const current = await chrome.declarativeNetRequest.getSessionRules();
    const rule = current.find((r) => isTabBlockRuleId(r.id));
    const tabs = new Set((rule && rule.condition.tabIds) || []);
    if (blocked === tabs.has(tabId)) return;
    if (blocked) tabs.add(tabId);
    else tabs.delete(tabId);
    await chrome.declarativeNetRequest.updateSessionRules(buildTabBlockRules([...tabs]));
  });
  tabBlockWrite = run.catch(() => {});
  return run;
}

function clearTabBlockRules(tabId) {
  if (typeof tabId !== "number" || tabId < 0) return Promise.resolve();
  return updateTabBlock(tabId, false).catch((e) => console.warn("Could not clear the tab SDK block", e));
}

// A new document in the tab: the previous page's injection no longer applies.
// onBeforeRequest for the main frame fires before the new page can request
// the SDK.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    clearTabBlockRules(details.tabId);
    if (details.tabId >= 0) {
      readOpenSdkTabs().then((tabs) => {
        const entry = tabs[details.tabId];
        if (entry && !McpPageTools.sameSite(entry.host, details.url)) forgetOpenSdkTab(details.tabId);
      });
    }
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);
chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabBlockRules(tabId);
  forgetOpenSdkTab(tabId);
  recentByTab.delete(tabId);
  earlyResponses.delete(tabId);
  recentDcByTab.delete(tabId);
  earlyDcContexts.delete(tabId);
  lastDcByTab.delete(tabId);
});

/**
 * Switch Redirect and Edit off (the edited SDK, URL and sites are kept), then
 * optionally reload open tabs on the listed sites so they get the real SDK.
 */
async function stopSdkTools(reload) {
  const current = await readMcpSettings();
  const sites = current.sites;
  current.forceSdk.enabled = false;
  current.localEdit.enabled = false;
  const settings = await writeMcpSettings(current);
  await syncSdkDnrRules(settings);
  let reloaded = 0;
  if (reload && sites.length) {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      let hostname = "";
      try {
        const url = new URL(tab.url || "");
        if (url.protocol === "http:" || url.protocol === "https:") hostname = url.hostname;
      } catch (_) {}
      if (!hostname || !siteMatches(sites, hostname)) continue;
      try {
        // Bypass the cache so the edited or redirected SDK is not reused.
        await chrome.tabs.reload(tab.id, { bypassCache: true });
        reloaded++;
      } catch (_) {}
    }
  }
  return { settings, reloaded };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && message.type;

  if (type === "MCP_GET_SETTINGS") {
    readMcpSettings().then((settings) => sendResponse({ ok: true, settings }));
    return true;
  }

  if (type === "MCP_SAVE_SETTINGS" || type === "MCP_REFETCH_SDK") {
    const next =
      type === "MCP_SAVE_SETTINGS" ? Promise.resolve(message.settings) : readMcpSettings();
    next
      .then((settings) => {
        const merged = mergeSettings(settings);
        if (type === "MCP_SAVE_SETTINGS") merged.localEdit.savedAt = Date.now();
        return withFetchedSdk(merged);
      })
      .then((settings) => writeMcpSettings(settings))
      .then((settings) => syncSdkDnrRules(settings).then(() => settings))
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) =>
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
      );
    return true;
  }

  if (type === "MCP_EVENT_RESPONSE") {
    // From js/contentScript.js only: a page has no access to runtime messaging.
    if (sender.id === chrome.runtime.id && sender.tab) onEventResponse(sender.tab.id, message.text);
    return false;
  }

  if (type === "MCP_DC_CONTEXT" || type === "MCP_DC_EXCEPTION") {
    if (sender.id === chrome.runtime.id && sender.tab) {
      if (type === "MCP_DC_CONTEXT") onDcContext(sender.tab.id, message.text);
      else onDcException(sender.tab.id, message.text);
    }
    return false;
  }

  if (type === "MCP_PAGE_DIAG") {
    const report = message.report && typeof message.report === "object" ? message.report : null;
    if (!report || !report.reportId) return false;
    saveDiagReport(report, sender.tab).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (type === "MCP_STOP_SDK_TOOLS") {
    stopSdkTools(!!message.reload)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) =>
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
      );
    return true;
  }

  if (type === "MCP_FETCH_SDK") {
    const url = String(message.url || "").trim();
    fetch(url)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error("HTTP " + res.status + " fetching SDK");
        }
        const text = await res.text();
        let fileName = "sdk.js";
        try {
          const path = new URL(url).pathname;
          fileName = path.split("/").pop() || fileName;
        } catch (_) {}
        sendResponse({ ok: true, text, fileName, contentType: res.headers.get("content-type") });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
      );
    return true;
  }

  if (type === "MCP_INJECT_LOCAL_SDK") {
    const tabId = message.tabId || (sender.tab && sender.tab.id);
    if (!tabId) {
      sendResponse({ ok: false, error: "No tab id" });
      return false;
    }
    // From the content script, sender.url is the page being loaded.
    const pageUrl = message.url || sender.url || (sender.tab && sender.tab.url) || "";
    openSdkFor(tabId, pageUrl)
      .then(async (entry) => {
        if (!entry || !sender.tab) return injectLocalSdk(tabId, pageUrl);
        // Opened from Tools with "Inject SDK & open page": the page's own SDK is blocked
        // in this tab and the chosen one is added as early as possible.
        const out = await runSdkInPage(tabId, sender.frameId, entry.src, "");
        return {
          injected: !!out.ok,
          skipped: !!out.skipped,
          error: out.error || "",
          status: { mode: "open-sdk", url: entry.src, servedBy: "redirect", injectWhenMissing: false },
        };
      })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) =>
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
      );
    return true;
  }

  if (type === "MCP_INJECT_MISSING_SDK") {
    const tabId = sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "No tab id" });
      return false;
    }
    injectMissingSdk(tabId, sender.frameId, sender.url || sender.tab.url || "")
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) =>
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
      );
    return true;
  }

  const reply = (p) => {
    p.then((result) => sendResponse({ ok: true, ...result })).catch((err) =>
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
    );
    return true;
  };
  // Tools page. Only extension pages (not content scripts) may ask.
  const fromExtensionPage = String(sender.url || "").startsWith(chrome.runtime.getURL(""));
  if (type === "MCP_OPEN_WITH_SDK" && fromExtensionPage) return reply(openWithSdk(message.url, message.sdkUrl));
  if (type === "MCP_SDK_INFO" && fromExtensionPage) return reply(sdkInfo(message.tabId).then((info) => ({ info })));
  if (type === "MCP_LIST_COOKIES" && fromExtensionPage) return reply(siteCookies(message.tabId));
  if (type === "MCP_CLEAR_SITE_DATA" && fromExtensionPage) {
    return reply(clearSiteData(message.tabId, message.scope === "all" ? "all" : "sdk", !!message.reload));
  }

  if (type === "MCP_PAGE_STATE_USAGE" && fromExtensionPage) return reply(pageStateUsage());
  if (type === "MCP_CLEAR_PAGE_STATE" && fromExtensionPage) return reply(clearPageState());

  if (type === "MCP_CLEAR_EVENTS_KEEP_SETTINGS") {
    // Captured page state goes with the events; SDK Tools and capture settings stay.
    Promise.all([readMcpSettings(), captureSettings()]).then(([settings, capture]) => {
      chrome.storage.local.clear(() => {
        forgetPageStateCaches();
        chrome.storage.local.set({ [MCP_SETTINGS_KEY]: settings, [McpPageState.SETTINGS_KEY]: capture }, () => {
          syncSdkDnrRules(settings).finally(() => sendResponse({ ok: true }));
        });
      });
    });
    return true;
  }

  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[McpPageState.SETTINGS_KEY]) {
    captureSettingsCache = McpPageState.mergeSettings(changes[McpPageState.SETTINGS_KEY].newValue);
    captureSettingsRead = Promise.resolve(captureSettingsCache);
  }
  if (area !== "local" || !changes[MCP_SETTINGS_KEY]) return;
  const settings = mergeSettings(changes[MCP_SETTINGS_KEY].newValue);
  syncSdkDnrRules(settings).catch((e) => console.error(e));
});

readMcpSettings()
  .then((settings) => syncSdkDnrRules(settings))
  .catch((e) => console.error("Initial SDK DNR sync failed", e));
