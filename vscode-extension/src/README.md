# Conduit

A Copilot-style coding agent for teams that can only use a **web** AI — Gemini Enterprise, ChatGPT, Claude, Copilot, DeepSeek and more. No API key, no MCP, no git required.

Conduit opens your AI chat in VS Code's integrated browser (an **AI Chat** tab you can hide while it keeps working), types into it for you, and runs a read → edit → verify loop against your project:

- **Explores the whole project**: tree, file reads, line ranges, regex search.
- **Edits files** with exact SEARCH/REPLACE blocks (no fragile line numbers), CRLF preserved.
- **Ask or Auto mode**: review a diff for each file before it is written, or let it apply immediately. `Revert Last` undoes a batch.
- **Verify loop**: set `conduit.checkCommand` (e.g. `python -m pytest -x -q`); results and VS Code problems are fed back to the AI.
- **Build / Plan modes**: Plan is read-only Q&A with `@@ANSWER` replies.
- **Composer**: `@` to attach files, `/` commands (/new /plan /build /ask /auto /browser /test /revert).
- **Any web AI**: pick the site from the chip under the composer, or *Custom URL…*.
- **Safe by default**: shell commands requested by the AI always ask first; paths cannot leave the project folder.

## Quick start
1. Install the `.vsix` (Extensions → ⋯ → *Install from VSIX…*).
2. Open your project folder. Click the **Conduit** icon in the Activity Bar.
3. Click the site chip → choose your AI (or *Custom URL…* for your company Gemini Enterprise link). Sign in once in the **AI Chat** tab that opens, then hide it with `Ctrl+Alt+C` (it keeps running). Needs VS Code 1.112+; older versions use a separate Edge/Chrome window.
4. Start a **new chat** there, type a task in Conduit, press **Enter** (`Ctrl+Alt+G` also works). Toggle Ask/Auto with `Ctrl+Alt+M`.

Manual mode (copy prompt → paste → copy reply) is also available from the right-click menu.

## Notes
- Uses a separate browser profile and a local-only debugging port (127.0.0.1). Check your organisation's policy on browser automation before use.
- If auto-detection of the chat box fails, set `conduit.inputSelector` / `conduit.sendSelector`.

© Lowcode — t.me/lowcode
