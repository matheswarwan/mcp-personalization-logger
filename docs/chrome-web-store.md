# Chrome Web Store listing: privacy practices

Text for the Privacy practices tab, checked against how the code uses each permission (version 0.5.0, not yet uploaded). Update it when permissions or features change.

## Single purpose

Debugging Salesforce Marketing Cloud Personalization and Data Cloud Web SDK implementations: capture and decode the events a site sends, and let developers test a replacement or edited SDK on chosen sites.

## Permission justifications

### scripting

Used by SDK Tools ("Redirect SDK" and "Edit SDK"). A developer chooses a replacement SDK URL, or loads and edits a copy of the Marketing Cloud Personalization SDK, and lists the sites to test it on. The extension uses chrome.scripting.executeScript to add that SDK to pages on the listed sites in two cases: the page does not load the SDK itself (the developer can turn this off), or the edited file is too large to serve in place of the SDK request (over 1,400 KB). It never runs on other sites, and nothing runs unless the developer turns a tool on.

It is also used by the Tools page, only when the developer clicks a button there: "Inject SDK & open page" adds the SDK script address the developer typed to the page they asked to open, in that new tab; "Read SDK info" reads the values the SDK on the chosen tab exposes (such as its anonymous id and consents) to show them on the Tools page; "Clear all cookies and site storage" clears the chosen tab's localStorage and sessionStorage.

Page state capture (data layer, SDK state, SDK cookies and screenshots are on by default; the developer can switch each part off in Tools) also uses it: when the extension sees an event request, it reads from the page that sent it the data layer variables the developer named, the SDK's anonymous id, consents and sitemap result, and the variable paths the developer listed as watches. A watch is parsed as a path by the extension and is never evaluated as code. What is read is stored locally with the event.

### declarativeNetRequest

Used by SDK Tools to swap the Marketing Cloud Personalization (evergage.min.js) or Data Cloud (c360a.min.js) SDK while a developer tests. Session rules redirect the SDK script request to a URL the developer enters, or to their edited copy, or block it when the edited copy is injected instead. While a tool is on, a rule also removes the Content-Security-Policy header from the listed sites' pages, because a page CSP would otherwise block the replacement SDK. After the extension adds the SDK to a page that did not load it, a rule blocks that tab's own later SDK requests until the tab navigates, so the SDK does not run twice. Rules only match SDK script files (evergage.js and its builds, c360a.js; plus the page responses of the listed sites for the CSP header), only on sites the developer has listed or tabs where the SDK was added, and are removed when the tool is switched off.

For a tab opened from Tools with "Inject SDK & open page", session rules limited to that tab block the page's own SDK, let the chosen SDK through and remove the page's Content-Security-Policy header, while the tab stays on that site. They are removed when the tab moves to another site or closes.

### cookies

Used by the Tools page, only when the developer clicks a button there, to list the cookies of the site in the tab they chose and to remove them: "Clear SDK cookies" removes the Personalization and Data Cloud SDK cookies (_evga_..., _sfid_...) so the developer can test as a new anonymous visitor; "Clear all cookies and site storage" removes every cookie that page receives. Cookies are shown only on the extension's own page and are not sent anywhere. Page state capture also stores them: by default only the Personalization and Data Cloud SDK cookies (_evga_..., _sfid_...), or all cookies of the site if the developer chooses that, or none if they switch it off. They are kept locally with each event so the developer can see how they changed between events.

### declarativeNetRequestWithHostAccess

Chrome requires host access for declarativeNetRequest redirect rules. The extension redirects the SDK script request (evergage.js or c360a.js from cdn.evgnet.com, cdn.evergage.com, cdn.c360a.salesforce.com or a self-hosted copy) to the developer's replacement or edited SDK, only on the sites the developer lists in SDK Tools, and removes the Content-Security-Policy header from those sites' pages while the tool is on. No other requests are redirected or changed.

### tabs

Used to read the URLs of the developer's open tabs in SDK Tools: to pre-fill "Page to open" with the most recently used web page and to offer one-click "add this site" chips for the Sites list. It is also used to open the Event Explorer, SDK Tools and the chosen test page in new tabs. Tab URLs are only shown on the extension's own pages; they are not stored beyond the settings the developer saves, and nothing is sent anywhere.

Unless the developer switches off "Screenshot of the tab" under Page state capture (on by default), chrome.tabs.captureVisibleTab takes a picture of the tab that sent an event, a short time after the event (500 ms by default), when that tab is the one showing, and stores it locally with the event (scaled down, the latest 200 kept).

### webRequest

Reads requests the page sends to Marketing Cloud Personalization (evergage.com/api2/event/), the Data Cloud Web SDK (c360a.salesforce.com/web/events/) and Einstein Web Recommendations (collect.igodigital.com collect calls and recommendation click redirects, recs.igodigital.com) to capture and decode the event payloads and their response status. Other requests are ignored. Data stays in local storage on the device.

### storage, unlimitedStorage

Captured events and SDK Tools settings are kept in chrome.storage.local on the device so the developer can review them in the popup and Event Explorer. The extension also keeps short notes on the last 15 page loads where SDK Tools was on (what it did there), for the Feedback page. unlimitedStorage prevents long test sessions from hitting the default quota. Nothing is sent off the device except a feedback report the developer chooses to send.

### Content script in the page's own world

A small script (js/response-capture.js) runs in the page's JavaScript world so it can hear the DOM events the Salesforce SDKs dispatch: evergage:onEventResponse (the campaigns a Personalization event returned) and the Data Cloud SDK's dataCloud:onBeforeEventSend and interactions:* events (sitemap match, SDK config, identity, consent and SDK errors). It only listens: it does not cancel or change those events, wrap page functions or send any request. What it reads is passed to the extension and stored locally next to the matching event. It never reads the Data Cloud authentication token.

### Host permission (<all_urls>)

Personalization and Data Cloud are installed on customers' own websites, which can be any domain. The extension needs to see the event requests these sites send, and to redirect SDK requests on, or add the SDK to, the sites a developer lists in SDK Tools.

## Remote code

No remote code is executed as part of the extension. Developers can choose to replace the page's own SDK with their own copy for testing; this only affects sites they list.

## Data usage

Captured events and settings stay in the browser's local extension storage until the developer clears them. With Page state capture (on by default; each part can be switched off in Tools), this also includes what the page held when each event was sent: the named data layer variables, SDK state, the site's SDK cookies (or all its cookies if the developer chooses that), the variables the developer lists as watches, and a screenshot of the visible tab. These can contain personal data and session cookies; they are stored only locally, never sent, included in the files the developer chooses to export or download (unless they untick "Include page state"; cookie values are hidden while "Hide personal data" is ticked), and removed by "Delete captured page state" or "Clear all". This includes, for Personalization events, the campaigns and recommended items the server returned (template code left out), and for Data Cloud events the SDK's context for that send (sitemap match, SDK config, identity and consent changes, SDK errors). For Einstein Web Recommendations events it includes a copy of the page's `window._etmc` data (org ID, the email address the site passed to `setUserInfo`, email job and subscriber IDs), read only from pages that sent a collect request and stored only locally. The only data sent anywhere is a feedback report, and only when the developer fills in the Feedback page and clicks Send: their message, an optional email address, and (unless they untick it) technical details shown in full on the page before sending: extension version, browser user agent, SDK Tools settings (site names, SDK URLs, file sizes, no SDK code), the extension's active rules, and notes from recent page loads with SDK Tools on (page address without query string). Captured event payloads are never sent. Reports go to the developer's feedback endpoint on Cloudflare Workers and are used only to fix problems and plan features.

For the "Data usage" form: tick "Website content" (page state capture stores data layer values, cookies and screenshots locally by default) and "Personally identifiable information" (only if the user types an email into Feedback); certify that data is not sold, not used for unrelated purposes, and not used for creditworthiness.
