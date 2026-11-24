# Playwright Relay & Tabs

Notation Lenses connects to a user's live Chrome session through `CDPRelayServer` and the Playwright Chrome Extension instead of requiring a Chrome remote-debugging port. `ExtensionProtocolV2` and `BrowserModel` translate between Chrome extension debugger events and Puppeteer CDP sessions.

## Relay endpoints and anchor tab

`CDPRelayServer` binds an ephemeral loopback port on `127.0.0.1` with two UUID-scoped WebSocket paths: `/cdp/<uuid>` for Puppeteer and `/extension/<uuid>` for the extension.

`createPlaywrightExtensionBackend` opens the extension's `connect.html` page in Chrome and waits up to 45000ms for initialization, skipping approval prompts when `PLAYWRIGHT_MCP_EXTENSION_TOKEN` is set.

After connecting, `renderPlaywrightAnchor` opens a background **Lenses** status tab and closes the connect page. Closing that status tab triggers `requestLeaseRelease`.

## Tab link state machine and detach cooldown

Chrome detaches `chrome.debugger` from an entire tab whenever another extension injects a frame, such as a password manager's autofill popup. The extension re-announces detached tabs after 150ms unless they re-detach rapidly.

```mermaid [TabLink state transitions]
stateDiagram-v2
  [*] --> connected: attachTab succeeds
  connected --> disconnected: debugger detach
  disconnected --> connected: extension re-announces tab
  disconnected --> removed: REATTACH_GRACE_MS (2000ms) expires
  disconnected --> disconnected: re-detach within REATTACH_COOLDOWN_MS (3000ms)
  connected --> closed: tabs.onRemoved
  disconnected --> closed: tabs.onRemoved
```

`REATTACH_GRACE_MS` waits 2000ms before treating a detach as a tab dragged out of the **Lenses** group. When a tab re-detaches within `REATTACH_COOLDOWN_MS` (3000ms), `BrowserModel` skips the removal timer so the tab stays disconnected during sign-in autofill.

## Tab handover across restarts

When a client restarts a stale broker, the extension ungroups existing tabs on disconnect. To preserve signed-in tabs across restarts, `prepareLeaseRelease` writes connected HTTP and HTTPS tabs to `tab-handover.json` with mode 0600:

| Phase | Behavior |
| :--- | :--- |
| Save | `saveHandover` writes `tabId`, `targetId`, and `url` per profile |
| Load | `takeHandover` reads and deletes the file within `HANDOVER_TTL_MS` |
| Adopt | `adoptTabs` re-attaches each `tabId` only if its `targetId` matches |

`HANDOVER_TTL_MS` expires handed-over tab records after 120000ms.

## Auth leases and Shadow DOM banner

`createBrokerAuthLeases` groups concurrent callers waiting on the same origin under one visible gate while keeping each caller's deadline and polling every 1000ms. Callers invoke `retain` and `close` so the gate survives gaps between retry polls without flickering.

In `cdp-host.ts`, `watchAuthGate` debounces main-frame `framenavigated` origin or pathname changes for 750ms before emitting a move exit.

Chrome detaches the debugger from a whole tab when another extension's frame loads in it, such as a password manager's inline menu. Chrome refuses to attach it again while the frame is there. Playwright Extension 0.6.0 reports a detached tab's URL only once: after one failed attach, it sends nothing more about the tab. Lenses therefore cannot see where a lost tab is, and a lost tab does not stand in for the site's sign-in state.

A sign-in or reuse tab the debugger has lost is handled as follows:

- A call that no wait covers, made within `LOST_SIGN_IN_MS` (5 minutes) of the detach, loads its target in a background tab of its own. The tab shares the profile's cookies. If the site is signed in, the call runs there and the tab replaces the lost one. If the site sends the load to a page the lens's `needs_*` rule matches, the call returns `needs_auth` with that page's URL and no `tab`.
- While a wait watches the lost tab, the wait checks the sign-in the same way: straight away, then every `SIGN_IN_CHECK_MS` (10000ms). When a check finds the site signed in, the wait ends and the call retries in the checked tab.
- While a wait watches the tab, each retry also asks the relay to attach the lost tab again, at most once every `SIGN_IN_RETRY_MS` (3000ms). When the attach succeeds, the retry reads the tab's current URL instead of the URL it was last seen at.
- After `LOST_SIGN_IN_MS`, a call that no wait covers leaves the lost tab behind and opens a tab of its own, which may load the sign-in page.
- When a resumed wait finds that its tab has closed or left the group, the broker calls `openAuthGate`. This opens a replacement tab only if the origin has no kept, detached or reused tab left, and the new wait brings it to the front.

The background tab never loads a sign-in page while the user may be signing in elsewhere. `guardSignIn` turns on Puppeteer request interception and aborts each main-frame navigation whose URL the lens's `needs_*` rule matches, before the request is sent. The site still receives the request for the lens URL (HL answers it with a 302 to its login page), but it never renders a sign-in step for the check. This matters for sites such as HL, whose second login step asks for different characters of a secret each time it is shown.

When a reattach fails with Chrome's "different extension" error, the relay logs the ID of the last `chrome-extension://` frame, target or request it saw in the tab's debugger events. Chrome's error does not name the extension.

`showAuthBanner` injects a closed Shadow DOM banner marked `[data-lenses-auth]` via `evaluateOnNewDocument`, keyed per tab so detached-debugger leftovers update in place.
