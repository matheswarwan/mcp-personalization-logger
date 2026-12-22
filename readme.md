# Interaction Studio (MCP) Logger

A Chrome extension that logs every event a page sends to Salesforce Marketing Cloud Personalization (formerly Interaction Studio, served by `evergage.min.js`), to the Data Cloud Web SDK (`c360a.min.js`) and to Einstein Web Recommendations (Marketing Cloud Engagement's `collect.js` from `collect.igodigital.com`). The payloads are base64 encoded, so the extension decodes them and shows formatted JSON, which makes debugging a site's personalization setup much quicker for developers and testers.

"MCP" here means Marketing Cloud Personalization, not the Model Context Protocol.

<img src="gitImages/explorer.png" alt="Event Explorer: sites, event stream and event details" width="100%"/>

## Installation

1. Unzip the extension (the latest build is in `dist/`).
2. Open `chrome://extensions`.
3. Turn on Developer mode.
4. Click **Load unpacked** and pick the unzipped folder.
5. Pin the extension.

## Use

1. Open a site that uses Marketing Cloud Personalization. Some examples: alc.ca, becu.org, macro.com.ar, lendingclub.com, zebra.com.
2. When an event is recorded, the icon changes color for a moment.
3. The popup lists the latest events across all sites (filter by site with the chips). Click an event to see its payload, copy it, or open it in the Explorer. A strip at the top says when Redirect or Edit SDK is on. **Decode a base64 payload** decodes an `event=` value you paste, and **Tools for this tab** opens the Tools page for the current tab.
4. **Open Explorer** shows every event: sites on the left (or All sites), the event stream in the middle (time to the millisecond, status, action, page) and the selected event's details and payload on the right. Filter by text, time range and status (All, OK or Failed), and sort newest or oldest first. The second row filters by **User** (the Evergage user id, or the anonymous id before login; the Data Cloud individual or device id), **Action**, **Page type** and **SDK**, each list showing how many events have that value. **Group by** User, Action, Page type, Page or SDK turns the stream into collapsible groups with their event count, failures and time span; **Only this** on a group filters to it. The **chart** above the stream shows events over time, stacked by the grouping (or by OK and Failed): hover a bar for its counts, click it to zoom to that period (**Back** returns), click a legend entry to filter to it, and **Table** shows the same numbers as a table. The event details have **Only this user**. Keys: `/` to search, `j`/`k` or the arrow keys to move between events, `Esc` to leave the search box.

Both `GET` requests with an encoded payload and `POST` requests with form data or a raw body are supported. The pages follow the system's light or dark mode, or pick **Light** or **Dark** with the theme switch in the top bar (in the popup, at the bottom). The choice applies to every page of the extension.

<img src="gitImages/popup.png" alt="Popup with recent events" width="320"/>

## Personalization responses

For Personalization events, the event details in the Event Explorer and in the popup (click a row) have a **Payload** and a **Response** tab; **Copy JSON** copies whichever is shown. The Response tab shows what `/api2/event/` returned: the result (`errorCode`), the user the server resolved (flagged when it differs from the anonymous id sent), the content zones the event asked for and which ones a campaign filled, one card per campaign (campaign, experience, user group with Control highlighted, content zone, template, recipe) with its recommended products or categories, and the raw response. Events with campaigns show a "N campaigns" badge in both lists.

The extension reads the response in the page: a small script listens for the SDK's `evergage:onEventResponse` event, which carries the parsed response and the event it answers. It does not change the event or wrap any page function. Template code (`compiledCampaignTemplates` bundles, 20-50 KB each) is left out when the response is saved, and responses are stored apart from the event list and read only when you open the tab. Responses are captured in tabs loaded after the extension is installed or updated; requests that failed and calls the SDK sends without waiting for a reply (campaign stats) have none. Chrome 111 or later.

## Data Cloud context

For Data Cloud Web SDK events, the second tab is **Context**: what the SDK knew when it sent the request.

- **SDK errors:** errors the SDK reported (`interactions:onException`), such as a sitemap custom function that found nothing on the page ("getValue for Color failed on product..."), and failed sends with the server's reply. Rows show a "N SDK errors" or "send failed" badge.
- **Interaction:** the interaction before the SDK mapped it (name, page type, catalog object, line items, user attributes, consents).
- **Sent to Data Cloud:** the events the SDK built from it in this request, with the current row highlighted.
- **Sitemap:** the page type that matched (flagged when none did and the default page config applied), the sitemap's page types, and the matched page type's listeners with whether each selector was found.
- **SDK log on this page:** initialisation, sitemap, identity and consent changes, and errors, with times relative to the send.
- **SDK config:** endpoint, app source id, cookie domain, consents, rate limiting and time tracking.

It comes from the same page script as Personalization responses, which only listens to the SDK's `interactions:*` and `dataCloud:*` events, and is matched to the request by the events' `eventId`. The `/web/events/` reply itself is empty (HTTP 204), and the authentication token the SDK fetches is never read.

## Einstein Web Recommendations

Sites that use Marketing Cloud Engagement's Einstein Web Recommendations load `//<MID>.collect.igodigital.com/collect.js` and call `_etmc.push([...])` (`setOrgId`, `setUserInfo`, `trackPageView`, `trackCart`, `trackConversion`, `trackWishlist`, `trackRating`, `updateItem`). collect.js sends each one as an image request to `nova.collect.igodigital.com/c2/<MID>/<track_page_view|track_cart|...>?payload=<JSON>` (or to the site's own host after `setFirstParty`). The extension logs those requests with the decoded payload, and logs recommendation requests to `<MID>.recs.igodigital.com/a/v2/<MID>/<page>/recommend.json` (or `.js`) with their query parameters (the recommendations themselves are in the response, which the extension does not read). Clicks on recommendations are logged too: each recommended item links through `<MID>.collect.igodigital.com/redirect/v3...`, and the extension decodes that link into the rule (such as MostPopular), item, position in the zone, zone, page and landing URL, and keeps the page it was clicked on and where it redirected. chatters.ca is an example site.

When a collect request is sent, the extension also reads `window._etmc` on that page and keeps a copy with the event: the org ID, `user_info` (the email given to `setUserInfo`), and, when the visitor came from a Marketing Cloud email link, `email_job_id`, `email_subscriber_id`, `email_list_id`, `email_job_batch_id`, `email_landing_url_id` and `mid` (from the link's `j`, `sfmc_sub`, `l`, `jb`, `u` and `mid` parameters). The event details show these fields first, then the whole `_etmc` copy and the payload. Tools > **Read SDK info** shows the page's current `_etmc` as well.

Every event has a **Source** badge: **IS** for Interaction Studio (Personalization), **DC** for the Data Cloud Web SDK and **EWR** for Einstein Web Recommendations. Einstein events get their own entry in the site list (`<site> | Einstein Recs (org: <MID>)`), and the Explorer's **Source** filter and **Group by Source** split the stream by product.

## Page state

The extension can keep what the page held when each event was sent: its data layer, SDK state, cookies, values you choose to watch, and a screenshot. Data layer, SDK state, the SDK cookies and screenshots are **on by default**; switch parts off, or add watches and other cookies, in **Tools > Page state capture**. It applies to every site where events are logged, and events captured with it get a **Page state** tab in the Event Explorer and the popup, and a "state" or "state + shot" badge in the lists.

- **Data layer:** `window.dataLayer`, or the names you list (`digitalData`, `utag_data`, a path such as `tc_vars`). An array is stored once per page load, and each event remembers how many entries it held, so twenty events on a page cost one copy. The tab lists the entries pushed since the previous event on that page first, with earlier ones folded. A data layer that is an object is stored again only when it changes. DOM elements, functions and circular references are replaced with short notes such as `(element <button#buy.btn>)`.
- **SDK state:** `SalesforceInteractions.getAnonymousId()`, `getConsents()`, `getSitemapResult()` and `getCookieDomain()`, `Evergage.getConfig()` and `getCurrentPage()`, and the data on `_etmc`. No function that sends anything is called.
- **Cookies:** the SDK cookies only (`_evga_…`, `_sfid_…`), or every cookie the page gets, HttpOnly ones included.
- **Watches:** paths from `window`, one per line, such as `digitalData.page.category`, `OnetrustActiveGroups` or `SalesforceInteractions.getSitemapResult().currentPage`. A path is names, dots, `[0]`, `["key"]`, and `()` to call a function without arguments; it is read as a path, never run as code. A function you list is called on every event, so list only ones that read.
- **Screenshot:** the visible part of the tab, at most 1280 px wide (about 100 KB), taken 500 ms after the event so the page has time to draw. Change the wait (0 to 5,000 ms) in Tools; with a long wait, an event that leaves the page shows the next one, and the tab says so. Chrome can only capture the tab that is showing, so events from background tabs get none (the tab says why). Events a tab sends within a second share one screenshot, and the latest 200 are kept (you can change the number).

SDK state, cookies and watches are stored once per distinct value, and the tab marks what is new or changed since the previous event. The page is read as soon as the extension sees the request, a few milliseconds after the SDK sent it. **Copy JSON** on the tab copies what it shows.

Page state stays in the browser, apart from the event lists. The oldest is removed past 200 screenshots, 300 page loads of data layer and 1,500 snapshots; **Delete captured page state** in Tools removes it all and keeps the events, and **Clear all** removes it with the events. A screenshot holds whatever was on screen and "all cookies" can include login sessions, so switch off what you do not need.

## Export

In the Event Explorer, **Export** works on the events in the current view (the selected site with the current filters) or on all sites with the same filters:

- **Copy for agent (Markdown):** copies a Markdown summary to paste into an AI assistant: what was exported and the filters used, a table of actions with counts and failures, the pages seen, failed requests, and then every event (oldest first) with its page, SDK, request URL and decoded payload. Each payload is cut at 4,000 characters so the text fits in a prompt.
- **Download Markdown:** the same document as a `.md` file, with full payloads.
- **Download JSON:** the same data as JSON (`summary` plus `events`), for scripts or other tools.
- **Download HTML report:** a single HTML file that works offline and needs no scripts: summary, pages, and one expandable entry per event, with the payload and page state as trees you can fold and unfold (long lists such as a data layer start folded, each item showing how it begins). It follows the system's light or dark mode.

**Include page state** (on by default) adds, for events captured with it, the data layer entries pushed since the previous captured event, SDK state, cookies and watches. **Download JSON** and **Download HTML report** also hold the screenshots (the HTML report shows them as images; events that share a screenshot carry it once). Markdown and the clipboard copies give the screenshot's size and time only.

**Hide personal data** is on by default. With page state included it also hides every cookie value. It cannot hide what a screenshot shows, so untick Include page state, or switch screenshots off in Tools, before sharing a file from pages with personal data on screen. It replaces email addresses (anywhere, including URL-encoded ones in page URLs) and the values of fields such as email, phone, first and last name, address, postal code, birth date, password, token and cookie with `[masked]`. Turn it off if you need the real values.

**Select several events:** tick the box on each row (Shift+click ticks a range, Ctrl or Cmd+click ticks a row, `x` ticks the event shown, the header box ticks everything in the view, Esc clears). Ticks stay when you change site or filters, so you can collect events from several sites. The bar above the list copies them for an agent or as JSON, or downloads them as JSON, Markdown or an HTML report; **Mask PII** hides personal data, as in Export. Export also offers **Selected** as its scope.

The event details panel also has **Copy for agent** for the selected event, **Copy JSON** for what the open tab shows (payload, response, context or page state), and **Download** as JSON, MD or HTML. A download is that one event with its payload and its whole page state: every data layer entry, SDK state, cookies, watches and, in JSON and HTML, the screenshot. Personal data is hidden as set in Export.

## SDK Tools

Open **SDK Tools** from the popup or the Explorer's top bar. Pick a **Mode** (Off, Redirect SDK or Edit SDK), list the **Sites** it applies to, and Save. Only one mode runs at a time, because Edit blocks the SDK request that Redirect would replace.

<img src="gitImages/sdk-tools.png" alt="SDK Tools with Redirect SDK selected" width="100%"/>

**Sites:** the tools only apply on the domains you list (subdomains included, so `example.com` covers `www.example.com`; `*` means every site). Every other site loads the SDK normally. Chips under the box add sites from your open tabs.

**Redirect SDK:** requests the listed sites make for the SDK, over http or https, go to the URL you enter instead. The SDK is matched by file name on any host (`cdn.evgnet.com`, `cdn.evergage.com`, `cdn.c360a.salesforce.com` or a self-hosted copy): `evergage.js`, `evergage.min.js`, `evergageTrackingOnly(.min).js`, `evergageSmall(.min).js` and `c360a(.min).js`.

- An https URL, or an http URL on `localhost` or `127.0.0.1`, loads directly.
- Chrome blocks any other http script on an https page (mixed content). For those URLs the extension fetches the file when you save and serves its contents in place of the SDK, so it still runs where the SDK tag is. Click **Fetch again** after changing the file. Files up to 1,400 KB work this way.
- Reload the site with the cache off after saving, so the browser does not reuse a cached SDK.

**Page CSP:** a site's Content Security Policy usually allows `cdn.evgnet.com` but not the replacement (a `data:` URL, `localhost` or another host), so the browser would refuse to run it. While Redirect or Edit is on, the extension removes the `Content-Security-Policy` header from the listed sites' pages. Switching the mode off puts it back on the next load. A CSP set in a `<meta>` tag can't be removed this way.

**Edit SDK:** load an SDK from a URL or a file, edit it, and compare it with the original or download it. Enter the **Page to open** and click **Inject and open**: the edited SDK is saved, the page's site is added to Sites if needed, and the page opens in a new tab. On the listed sites, the SDK request is answered with your edited copy, so it runs exactly where the SDK tag is, until you switch the mode off.

**Inject into pages without the SDK** (under Sites, on by default): in both modes, a page on a listed site that has no SDK tag once its HTML is parsed gets the SDK added, as a script tag for the replacement URL or by running your edited copy, like the Salesforce Interactions SDK Launcher's Inject SDK.
If the page then requests the SDK itself (a tag manager adding it late), that request is blocked in that tab, so only one copy runs.
The block ends when the tab loads another page.
Turn the option off to leave pages without the SDK alone.

**Editor:** the Edit box is [Ace](https://ace.c9.io/) (bundled in `vendor/ace`, BSD licence): JavaScript highlighting, search (Ctrl+F or Cmd+F), go to line (Ctrl+L), and a syntax check. A syntax error shows above the editor (click it to jump there), and Save or Inject and open asks first, because one syntax error stops the whole SDK from running.

**Console:** while a mode is on, the site's console says so when the page starts loading. The code served in place of the SDK starts by logging "This page is running your edited SDK", with the save time and an id; SDK Tools shows the same id after Save, so you can tell which save is running. If the replacement was blocked (for example by a CSP in a `<meta>` tag) or did not run although the page has the SDK tag, the console says that too. In DevTools the served file is named `mcp-sdk-tools/edited-sdk.js`.

**Stop:** while a mode is on, **Stop and reload** (in the SDK Tools save bar) or **Stop** (in the popup's SDK strip) switches it off and reloads the open tabs on the listed sites, so they load the real SDK again. Your edited SDK, replacement URL and sites are kept for next time.

An edited file over 1,400 KB is too large to serve that way. Then the CDN SDK is blocked and your copy is injected when the page starts loading instead; it can run after the page's own inline scripts, and a CSP set in a `<meta>` tag can block it.

## Tools

**Tools** (in the top bar, and **Tools for this tab** in the popup) has five parts:

- **Decode a payload:** paste a whole beacon URL, the `event=` value (base64, URL-encoded or base64url), a form body or JSON, and see the JSON. The Explorer's **Decode** button opens it.
- **Page state capture:** what to keep with each event (data layer, SDK state, cookies, watches, screenshot), how much is stored, and **Delete captured page state**. See Page state above.
- **Open a page with the SDK:** enter a page and an SDK script (`evergage.min.js`, `c360a.min.js` or a self-hosted copy), then **Inject SDK & open page**. The page opens in a new tab with that SDK, even if the page has none. In that tab the page's own SDK is blocked and its Content-Security-Policy header is removed, while the tab stays on the same site (subdomains included). The site's console says what happened.
- **SDK on this tab:** **Read SDK info** reads `SalesforceInteractions`, `Evergage` and `_etmc` (Einstein Web Recommendations, data only) on the chosen tab. It calls their get, is and has functions that take no arguments, such as `getAnonymousId()` and `getConsents()` (marked "doc", documented by Salesforce), shows their values and properties, and lists the other functions without calling them. Functions whose names suggest a server request (recommendations, campaigns, send, fetch) are never called. **Copy as JSON** copies the result.
- **Cookies on this tab's site:** **Show cookies** lists every cookie the page gets, SDK cookies (`_evga_…`, `_sfid_…`) first. **Clear SDK cookies** makes you a new anonymous visitor; **Clear all cookies and site storage** also removes the other cookies (including ones on a parent domain) and the page's localStorage and sessionStorage. The tab reloads afterwards unless you untick it.

## Feedback

**Feedback** (in the popup, Events and SDK Tools) sends a message to the developer. With **Include technical details** on (the default), it adds the extension version, browser, SDK Tools settings (sites, URLs, file sizes and ids, not your SDK code), the extension's active rules, and what SDK Tools did on the last 15 page loads where it was on. The page shows all of it before you send, and **Copy technical details** copies it. No captured event payloads are sent.

While SDK Tools is on, the extension keeps those page notes itself, so there is no need to copy console logs. The same notes appear in the site's console (DevTools, Console, filter for `MCP Logger`).

## Development

- Unit tests for the export code: `cd tests && npm test` (Node's built-in test runner, no install needed).
- Browser smoke test (loads the unpacked extension in Chrome with Puppeteer): `cd tests && npm install && npm run test:smoke`. Optional environment variables: `CHROME_PATH` (a local Chrome or Chromium), `HEADLESS=1`, and `CHROME_ARGS` (for example `--no-sandbox` where the sandbox is unavailable).
- Page state end-to-end test (data layer, SDK state, cookies, watches and screenshots on a local site, in a real Chrome): `cd tests && npm run test:e2e-state`.
- Chrome Web Store privacy text (permission justifications): `docs/chrome-web-store.md`.
- Package a release: `./package.sh` writes `dist/interaction-studio-mcp-logger-v<version>.zip`, without tests and dev files.
