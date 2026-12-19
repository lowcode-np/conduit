# Conduit

Coding agent that drives the web AI you already use. No API key, no server, no account.

Conduit connects a local project folder to an AI chat site you are already signed in to. The AI explores your files, proposes edits and applies them, while Conduit handles the file access on your machine.

Works with ChatGPT, Claude, Gemini, Gemini Enterprise, Microsoft 365 Copilot, GitHub Copilot, DeepSeek, Grok, Perplexity, Mistral, Qwen, Kimi, Poe, LM Arena, OpenRouter, local UIs (Open WebUI / LibreChat) and more. Any other site: open it, click the site chip in Conduit and choose **Allow**.

## Features

- **Build / Plan modes** - edit files, or read-only questions and planning
- **Ask or Auto** - review every diff before it is written, or apply automatically; one-click revert
- **Explores the project** - file tree, reads, line ranges, regex search
- **Exact edits** - SEARCH/REPLACE blocks, CRLF preserved
- **Verify loop** (VS Code) - run a check command and feed the result back to the AI
- **Composer** - `@` to attach files, `/` commands, built-in file explorer
- **Local by design** - your code stays on your machine and goes only to the AI site you choose

## Install

- Microsoft Edge Add-ons: _link after review_
- Chrome Web Store: _link after review_
- VS Code Marketplace: _link after review_
- Open VSX (Cursor, Windsurf, VSCodium): _link after review_

## Repository layout

```
browser-extension/src   Edge / Chrome side panel
vscode-extension/src    VS Code / Cursor / Windsurf
build.ps1               build both packages
```

## Build

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1            # both
powershell -ExecutionPolicy Bypass -File .\build.ps1 -Browser   # browser zip, no Node needed
powershell -ExecutionPolicy Bypass -File .\build.ps1 -VSCode    # .vsix, needs Node.js
```

Browser zip: `browser-extension/dist/conduit-browser-<version>.zip`
VS Code: `vscode-extension/dist/conduit-vscode-<version>.vsix`

## Privacy

Conduit has no server. It does not collect, store, sell or share your data. See [PRIVACY.md](PRIVACY.md).

## License

MIT - see [LICENSE](LICENSE).

© Lowcode - https://t.me/lowcode
