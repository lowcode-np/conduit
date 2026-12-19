# Conduit (Edge / Chrome extension)

Turn any AI chat site into a coding agent for a local project folder — no API key. Build / Plan modes, Ask-before-apply or Auto, diff review, revert.

Works with ChatGPT, Claude, Gemini, Gemini Enterprise, AI Studio, Copilot, DeepSeek, Grok, Perplexity, Mistral, Qwen, Kimi, Poe. Other sites: open them, click the site chip → **Allow**.

## Install (dev)
1. `edge://extensions` → **Developer mode** → **Load unpacked** → this folder.
2. Open your AI chat in a tab and sign in. Start a new chat.
3. Click the Conduit icon → folder chip → pick your project → type a task → Enter.

## Composer
- `Enter` send · `Shift+Enter` newline
- `@` mention files (attached to the first message) · `/` commands: /new /build /plan /ask /auto /files /revert /settings
- Header: new session · file explorer · revert · settings

Browser mode cannot run shell commands; the AI lists what you should run when it finishes.

© Lowcode — t.me/lowcode
