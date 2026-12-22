# Work in progress

## 0.5.0 (2026-12-22): page state capture (branch `page-state-capture`, not uploaded)
- Built: data layer, SDK state, cookies, watches (paths only) and screenshots with each event; on by default except watches and non-SDK cookies (user, 2026-12-22), screenshot taken 500 ms after the event (setting); Page state tab in the Explorer and the popup; settings, usage and delete in Tools; "Include page state" in exports (on by default, screenshots in JSON and HTML); Download JSON / MD / HTML on the event panel.
- Checked: unit 84/84 (11 new), `page-state-e2e.mjs` 30/30 in Chrome for Testing 148 (headless, local site), smoke 13/13, Tools E2E passes. The user tried it on www.uat.alc.ca (screenshot at 0 ms showed a half-drawn page, hence the delay).
- Packaged: `dist/interaction-studio-mcp-logger-v0.5.0.zip`. Before upload: update the store privacy tab from docs/chrome-web-store.md (new data stored: cookies, screenshots, page variables), package.
- Not done (phase 2): data layer pushes as rows in the event timeline (needs a hook on `dataLayer.push`); snapshot at the exact send for Personalization (the page is read when webRequest sees the request, a few ms later); full-page or background-tab screenshots (debugger API); per-site capture list; value-level diff inside objects; iframes' screenshots are the tab's.

## 0.4.0 (2026-12-02): responses, Data Cloud context, Einstein clicks
- Live in the Chrome Web Store (2026-12-02), `dist/interaction-studio-mcp-logger-v0.4.0.zip`. Includes the Einstein Web Recommendations work (feedback #1002) and everything in 0.3.0, which was never uploaded. No new permissions; adds `minimum_chrome_version` 111 and a MAIN-world content script (store note in docs/chrome-web-store.md).
- Response tab in the Explorer and the popup (shared `js/response-view.js`), "N campaigns" badge on rows. Unit 63/63 (`tests/responses.test.mjs`, 8 new), smoke 13/13, live check on meublesrd.com (4 campaigns, 12 products, no page errors).
- Data Cloud Context tab (2026-12-02): `js/dc-context.js`, Context tab and badges in Explorer and popup. Unit 70/70 (`tests/dc-context.test.mjs`, 7 new), smoke 13/13, live on shop.canon.ca. Fixed: detail that arrived before its event was logged was dropped (write order in `saveEvent`).
- Einstein (chatters.ca, 2026-12-02): collect calls are image pixels (202, GIF), nothing to read; chatters' carousels are Athos Commerce, not Einstein. Recommendation clicks are now logged and decoded (unit 73/73, 3 new; checked with a local site). Possible next: read `recommend.json` responses with a fetch/XHR wrapper.
- Not done yet: campaign filter / group by in the Explorer, responses in exports, iframes (scripts run in the top frame only), explain data (needs a signed-in Personalization session to see its shape), Einstein recommend.json responses.

## Feedback #1002 (2026-11-17): Einstein Web Recommendations
- Merged (PR #3); ships in 0.4.0.
- Captures collect.igodigital.com collect calls (and first-party /c2/ calls) plus recs.igodigital.com recommendation requests; keeps a `window._etmc` snapshot per collect event; Source badge IS / DC / EWR on rows (Explorer, popup), Source filter and group-by; Einstein section in event details; `_etmc` in exports (email masked, job ids kept) and Tools > Read SDK info.
- Unit tests 55/55 (`tests/einstein.test.mjs`, 8 new). Not checked in a browser: the Jetson's llama-server (4.5 GB) leaves under 600 MB free, so mem-guard kills Chrome. Check on chatters.ca (org 546002015) once a browser can run: collect events appear, `_etmc` snapshot present, an email link (`?j=..&sfmc_sub=..&l=..&u=..&jb=..&mid=..`) fills the job fields.
- D1 row #1002 not yet marked (no version decided).

## State (2026-11-13)
- 0.2.0 was live in the Chrome Web Store until 0.4.0.
- 0.3.0 committed and packaged (`dist/interaction-studio-mcp-logger-v0.3.0.zip`), not yet uploaded: Tools page (feedback #1001 decoder in Explorer and popup, plus user asks: Inject SDK & open page, SDK info, clear cookies). Adds the `cookies` permission; justification in docs/chrome-web-store.md.
- Checked live with the real Data Cloud and Personalization SDKs (see claude-context.md). Unit 47/47, Tools E2E 16/16 (five runs in a row), SDK Tools E2E 30/30, smoke 13/13.
- 0.3.0 was never uploaded; its changes shipped in 0.4.0.

## Shipped in 0.2.0
- SDK Tools injects the SDK into listed pages that never load it (Redirect and Edit), with a per-tab block so a late page SDK does not run twice. Setting `injectWhenMissing`, checkbox under Sites.
- SDK matching by file name on any host (adds `cdn.evergage.com`, self-hosted copies, `evergageTrackingOnly`, `evergageSmall`).
- Theme switch (System, Light, Dark) on every page.
- Popup header fits 420px.
- `tests/sdk-inject-e2e.mjs`: real-Chrome E2E for SDK Tools, 30 cases. Smoke test uses Cmd for multi-select on macOS.

## Notes for next time
- SDK Tools' per-tab block (`buildTabBlockRules`, 0.2.0) is tab-wide and removed asynchronously on main-frame navigation, like the open-with-SDK rules were before they were scoped by site (that race made the Tools E2E fail intermittently). A page on another site loaded in the same tab could have its SDK blocked in that short window. Not seen in the 30 SDK Tools E2E cases; fix the same way (scope by the page's site with `initiatorDomains`).
- Not checked on a real customer site with a strict `<meta>` CSP: an injected SDK is blocked there (the console says so).
- The E2E and smoke tests need local port binding and a Chrome launch, which the Claude sandbox blocks; run them outside it.
