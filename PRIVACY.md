# Brisktab Privacy Policy

*Last updated: December 26, 2026*

Brisktab is a Chrome extension plus a small program that runs on your own computer. Together they let an AI agent you choose (for example Google Antigravity) read and operate web pages in your browser.

## What Brisktab does with your data

- **Nothing leaves your computer through Brisktab.** The extension talks only to the Brisktab bridge running on your own machine, at `127.0.0.1`, or through Chrome Native Messaging. Brisktab has no servers, no accounts, no analytics and no tracking.
- **What the agent can see.** When your agent asks for it, Brisktab reads content from web pages: text, page structure, form fields, screenshots, console messages and network request details. If you turn on the optional permissions, it can also read your browsing history, bookmarks and downloads list. Brisktab hands this to the agent you connected and to no one else.
- **Your agent's own policy applies.** Your agent may send what it receives to its AI model provider. That is governed by your agent's privacy policy, not this one.
- **Passwords, one-time codes and card details.** Password fields, and fields a site labels as a one-time code or card details, are masked in page reads, searches and text extraction. The `execute_js` tool runs your agent's own JavaScript in the page, as browser developer tools do, and can read anything the page can. The “Act on trusted sites” mode asks before a script runs on any site you haven’t trusted, and “Only read” asks before every script.
- **Stored on your computer.** Your settings and the bridge token are stored locally, in Chrome extension storage and in `~/.brisktab/bridge.json`. GIF recordings and exports are saved only where you or your agent choose.

## Your controls

- Choose a permission mode (Autopilot, Balanced or Strict), and allow or block specific domains.
- Pause all agent control at any time with the Kill Switch (`Alt+Shift+P`).
- Browsing history access needs a one-time Chrome permission and your approval for every search. You can revoke the optional permissions in the side panel.
- Uninstalling the extension removes its stored settings.

## Sale and sharing

Brisktab does not sell user data, does not transfer it to third parties, and does not use it for advertising, creditworthiness or any purpose unrelated to the agent tasks you ask for.

## Contact

Questions: open an issue in the Brisktab repository.
