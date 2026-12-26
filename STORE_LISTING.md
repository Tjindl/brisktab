# Chrome Web Store submission

Ready-to-paste text for the Chrome Web Store Developer Dashboard. Build the upload with `npm run package:extension`; it creates `dist/brisktab-extension-<version>.zip`.

## Store listing

**Name:** Brisktab

**Summary** (from manifest, 132 characters max):
Let AI agents drive your real Chrome over a fast local MCP bridge: batch actions, snapshot diffs, Set-of-Marks, safety controls.

**Category:** Developer Tools

**Description:**
Brisktab lets the AI agent on your computer (Google Antigravity or any MCP client) use your real Chrome: open tabs, read pages, click, type, fill forms and debug web apps, while you stay in control.

Before you start: Brisktab needs its free bridge on your computer (Node.js 18+). After adding the extension, run "npx brisktab setup" in a terminal; it connects by itself. Guide: https://tjindl.github.io/brisktab/docs.html#install

Built for speed:
• Batch up to 25 steps (click, type, wait) in a single agent turn
• Incremental page snapshots send only what changed, cutting tokens by 60–95%
• Set-of-Marks screenshots label every clickable element
• Reads open Shadow DOM and same-origin iframes
• Connects instantly over a local WebSocket, with no Chrome restart

Built for safety:
• Three permission modes: do everything, act only on trusted sites, or only read
• Allow and block lists for domains
• Passwords, one-time codes and card details are masked in page reads, searches and text extraction
• Approve actions from the side panel or a notification
• Kill Switch (Alt+Shift+P) stops all agent control instantly

Private by design: Brisktab talks only to a bridge on your own computer. No accounts, no servers, no analytics.

Setup guide and full docs: https://tjindl.github.io/brisktab/docs.html

Brisktab is free and open source. If it saves you time, you can support it at https://www.patreon.com/Brisktab or https://www.buymeacoffee.com/brisktab

**Images** (regenerate with `npm run store-assets`; they are real captures of the extension during a real task):

| Field | File |
|---|---|
| Store icon, 128×128 | `extension/icons/icon-128.png` |
| Screenshot 1, 1280×800 | `store/screenshot-1-activity.png`: the side panel after the agent sent a chat message |
| Screenshot 2, 1280×800 | `store/screenshot-2-approval.png`: an approval request in the strictest mode |
| Screenshot 3, 1280×800 | `store/screenshot-3-settings.png`: permission modes and site lists |
| Small promo tile, 440×280 | `store/promo-small.png` |

**Website:** https://tjindl.github.io/brisktab/

**Support URL:** https://github.com/Tjindl/brisktab/issues

## Privacy practices tab

**Single purpose:**
Lets an AI agent that the user runs on their own computer read and operate web pages in the user's Chrome browser, under the user's control.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `tabs` | List, open, focus and close tabs when the agent works across tabs. |
| `tabGroups` | Put the tabs each agent session opens into its own labeled tab group, so the user can see what the agent touched. |
| `scripting` | Inject the page-reading and interaction script into a tab only when the agent acts on that tab. Nothing is injected on other pages. |
| `storage` | Save the user's settings (permission mode, domain lists, bridge connection). |
| `alarms` | Keep the connection to the local bridge alive while the MV3 service worker sleeps. |
| `sidePanel` | Show the Command Center: live activity, approvals, settings and the Kill Switch. |
| `debugger` | Attached only on demand, for real keyboard and mouse input in rich editors, scripts on pages whose Content-Security-Policy blocks them, screenshots of a covered or minimized window, and explicit DevTools-protocol requests. It detaches automatically a few seconds after use. |
| `nativeMessaging` | Optional connection to the user's locally installed Brisktab bridge, without pasting a token. |
| `webNavigation` | Detect when a navigation started by the agent has finished, so the next read sees the loaded page. |
| `notifications` | Show approval requests (Allow or Deny) when the side panel is closed. |
| `history` (optional) | Search browsing history when the agent asks. Granted by the user once, and every search is approved individually. |
| `bookmarks` (optional) | Search bookmarks when the agent asks. Granted by the user. |
| `downloads` (optional) | List downloads, or wait for one, so the agent can find a file it downloaded. Granted by the user. |
| Host permission `<all_urls>` | The user decides which sites the agent works on, so the extension must be able to act on any site. Domain allow and block lists in settings restrict this. |

**Remote code:** The extension ships all of its own code. However, the `execute_js` tool runs JavaScript that the user's agent supplies, inside the page (not in the extension), the way DevTools does. Declare this honestly and use the justification above; it is the part most likely to draw reviewer questions.

**Data usage:** Check *Website content*, *Web history* and *User activity*. Certify that data is not sold, not used for purposes unrelated to the single purpose, and not used for creditworthiness or lending.

**Privacy policy URL:** https://tjindl.github.io/brisktab/privacy.html (built from `PRIVACY.md` by the website workflow).
