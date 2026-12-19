# Changelog
## 3.6.4
- Fixed "timeout waiting for reply" on long replies: an outdated helper left in an already-open AI tab is now replaced on the next send.
- The reply timeout never cuts a reply that is still streaming; it only counts once the site is idle.
- A reply that ends without the `@@END` marker is returned from `@@BEGIN` onward instead of failing.
- Stop now also ends the wait loop inside the AI tab; a new send always replaces any older wait.
## 3.6.3
- Compact project map: the tree now comes with one line per file listing its top-level functions/classes (JS/TS, Python, C#/Java/Kotlin, Go, Rust, PHP, Ruby) inside a ~5k character budget, so the AI understands a big project without reading every file.
- Automatic fallback to the external browser window when the integrated browser fails to open.
## 3.6.2
- No reply timeout by default (`conduit.replyTimeoutSec` = 0): long code replies keep going until they finish; Stop still cancels.
- The "no @@END marker" fallback no longer fires while the AI site is still generating.
## 3.6.1
- Fixed: the CDP proxy is requested from the integrated-browser page session with the documented `extension.js-debug.requestCDPProxy` command (fixes "Unknown request: requestCDPProxy" / "No debugger available").
## 3.6.0
- The AI page now opens in **VS Code's integrated browser** (AI Chat tab, VS Code 1.112+): sign in there once.
- Tab is named after the AI provider (Gemini Enterprise, ChatGPT, …).
- Hide (`Ctrl+Alt+C`, globe button or `AI` status-bar item) sends the tab behind your code; the page keeps running so the agent keeps working. Show brings it back. *Close* really closes it.
- Older VS Code, or `conduit.browserView` = `window`: external Edge/Chrome window as before (hide moves it off-screen).
- Multi-root workspaces: works in the folder chosen on the folder chip (else the active editor's folder).
## 3.5.0
- Works with the folder opened in VS Code - no separate folder picker.
- Hide / show the AI browser window (panel buttons or command palette, Windows). The browser keeps running hidden.
- Publisher `lowcode-np`, display name Conduit Agent.
## 3.4.0
- Free & open source (MIT): no usage limits, no license key.
- ♥ Support sheet: PromptPay Thai QR (generated), Gumroad, Ko-fi.
## 3.3.0
- 30 AI sites in a grouped picker (Popular / Work / Multi-model / Asia / Local), shared sites.js with the browser extension.
## 3.2.0
- New OpenCode-style UI: composer with Build/Plan + Ask/Auto, context chips, slash commands, @file mentions.
- Plan mode (read-only, @@ANSWER replies).
- Works with any web AI: site picker + custom URL.
- More robust send: waits for the send button, detects generation; fixes messages stuck in the chat box.
- Free/Pro licensing (same key as the browser extension).
## 3.1.0
- Renamed to Conduit, new icon.
## 3.0.x
- Autonomous agent loop through the Gemini Enterprise web UI (Edge/Chrome via DevTools Protocol).
- Ask/Auto modes, diff preview, revert, check-command feedback loop.
