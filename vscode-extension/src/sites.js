// Single source of truth for supported AI chat sites (browser extension + VS Code + injected page script).
// re: tested against "hostname + pathname" (extension) or the full URL (VS Code / CDP) — keep it unanchored.
// input / send / stop: CSS hints; generic auto-detection is the fallback, user selectors always win.
(function (root) {
  const SITES = [
    // ---- Popular ----
    { g: 'Popular', name: 'ChatGPT', url: 'https://chatgpt.com/', hosts: ['chatgpt.com', 'chat.openai.com'], re: /(^|[/.])(chatgpt\.com|chat\.openai\.com)/,
      input: '#prompt-textarea', send: '[data-testid="send-button"],#composer-submit-button', stop: '[data-testid="stop-button"]' },
    { g: 'Popular', name: 'Claude', url: 'https://claude.ai/new', hosts: ['claude.ai'], re: /(^|[/.])claude\.ai/,
      input: 'div.ProseMirror[contenteditable="true"]', send: 'button[aria-label="Send message"],button[aria-label="Send Message"]', stop: 'button[aria-label="Stop response"]' },
    { g: 'Popular', name: 'Gemini', url: 'https://gemini.google.com/app', hosts: ['gemini.google.com'], re: /(^|[/.])gemini\.google\.com/,
      input: 'rich-textarea .ql-editor', send: 'button.send-button,button[aria-label*="Send"]', stop: 'button[aria-label*="Stop"]' },
    { g: 'Popular', name: 'Grok', url: 'https://grok.com/', hosts: ['grok.com'], re: /(^|[/.])grok\.com|x\.com\/i\/grok/,
      input: 'textarea[aria-label],div.ProseMirror[contenteditable="true"]', send: 'button[type="submit"]', stop: 'button[aria-label*="Stop"]' },
    { g: 'Popular', name: 'DeepSeek', url: 'https://chat.deepseek.com/', hosts: ['chat.deepseek.com'], re: /(^|[/.])chat\.deepseek\.com/,
      input: 'textarea#chat-input,textarea', send: '', stop: '' },
    { g: 'Popular', name: 'Copilot', url: 'https://copilot.microsoft.com/', hosts: ['copilot.microsoft.com'], re: /(^|[/.])copilot\.microsoft\.com/,
      input: 'textarea#userInput,textarea[data-testid="composer-input"]', send: 'button[data-testid="submit-button"],button[aria-label*="Submit"]', stop: 'button[data-testid="stop-button"],button[aria-label*="Stop"]' },
    { g: 'Popular', name: 'Perplexity', url: 'https://www.perplexity.ai/', hosts: ['www.perplexity.ai', 'perplexity.ai'], re: /(^|[/.])perplexity\.ai/,
      input: '#ask-input,textarea', send: 'button[aria-label="Submit"],button[data-testid="submit-button"]', stop: 'button[aria-label*="Stop"]' },
    { g: 'Popular', name: 'Meta AI', url: 'https://www.meta.ai/', hosts: ['www.meta.ai', 'meta.ai'], re: /(^|[/.])meta\.ai/,
      input: 'div[contenteditable="true"][role="textbox"],textarea', send: '[aria-label="Send Message"],[aria-label="Send message"]', stop: '[aria-label*="Stop"]' },
    { g: 'Popular', name: 'Mistral Le Chat', url: 'https://chat.mistral.ai/chat', hosts: ['chat.mistral.ai'], re: /(^|[/.])chat\.mistral\.ai/,
      input: 'div.ProseMirror[contenteditable="true"],textarea', send: 'button[type="submit"]', stop: 'button[aria-label*="Stop"]' },

    // ---- Work / Enterprise ----
    { g: 'Work', name: 'Gemini Enterprise', url: 'https://vertexaisearch.cloud.google.com/', hosts: ['vertexaisearch.cloud.google.com', 'business.gemini.google'], re: /vertexaisearch\.cloud\.google\.com|business\.gemini\.google/,
      input: '', send: '', stop: '' },
    { g: 'Work', name: 'Microsoft 365 Copilot', url: 'https://m365.cloud.microsoft/chat', hosts: ['m365.cloud.microsoft', 'copilot.cloud.microsoft', 'www.microsoft365.com'], re: /m365\.cloud\.microsoft|copilot\.cloud\.microsoft|microsoft365\.com\/chat/,
      input: 'div[contenteditable="true"][role="textbox"],textarea', send: 'button[aria-label="Send"],button[aria-label*="Submit"]', stop: 'button[aria-label*="Stop"]' },
    { g: 'Work', name: 'GitHub Copilot', url: 'https://github.com/copilot', hosts: ['github.com'], re: /github\.com\/copilot/,
      input: 'textarea#copilot-chat-textarea,textarea[placeholder*="Ask"]', send: 'button[aria-label="Send"],button[aria-label="Send now"]', stop: 'button[aria-label*="Stop"]' },
    { g: 'Work', name: 'Google AI Studio', url: 'https://aistudio.google.com/prompts/new_chat', hosts: ['aistudio.google.com'], re: /(^|[/.])aistudio\.google\.com/,
      input: 'ms-prompt-input-wrapper textarea,ms-autosize-textarea textarea', send: 'run-button button,button[aria-label="Run"]', stop: 'run-button button.stoppable' },
    { g: 'Work', name: 'Cohere', url: 'https://dashboard.cohere.com/playground/chat', hosts: ['dashboard.cohere.com'], re: /dashboard\.cohere\.com/,
      input: 'textarea', send: 'button[type="submit"]', stop: '' },

    // ---- Multi-model ----
    { g: 'Multi-model', name: 'Poe', url: 'https://poe.com/', hosts: ['poe.com'], re: /(^|[/.])poe\.com/,
      input: 'textarea[class*="GrowingTextArea"]', send: 'button[data-button-send="true"]', stop: 'button[class*="StopButton"]' },
    { g: 'Multi-model', name: 'HuggingChat', url: 'https://huggingface.co/chat/', hosts: ['huggingface.co'], re: /huggingface\.co\/chat/,
      input: 'textarea', send: 'button[type="submit"]', stop: '' },
    { g: 'Multi-model', name: 'OpenRouter', url: 'https://openrouter.ai/chat', hosts: ['openrouter.ai'], re: /openrouter\.ai\/chat/,
      input: 'textarea', send: 'button[aria-label*="Send"]', stop: '' },
    { g: 'Multi-model', name: 'LMArena', url: 'https://lmarena.ai/', hosts: ['lmarena.ai'], re: /(^|[/.])lmarena\.ai/,
      input: 'textarea', send: 'button[type="submit"]', stop: '' },
    { g: 'Multi-model', name: 'T3 Chat', url: 'https://t3.chat/', hosts: ['t3.chat'], re: /(^|[/.])t3\.chat/,
      input: 'textarea#chat-input,textarea', send: 'button[type="submit"]', stop: 'button[aria-label*="Stop"]' },
    { g: 'Multi-model', name: 'Duck.ai', url: 'https://duck.ai/', hosts: ['duck.ai'], re: /(^|[/.])duck\.ai|duckduckgo\.com\/\?.*ia=chat/,
      input: 'textarea[name="user-prompt"],textarea', send: 'button[type="submit"]', stop: '' },
    { g: 'Multi-model', name: 'You.com', url: 'https://you.com/', hosts: ['you.com'], re: /(^|[/.])you\.com/,
      input: '#search-input-textarea,textarea', send: 'button[type="submit"]', stop: '' },
    { g: 'Multi-model', name: 'Phind', url: 'https://www.phind.com/', hosts: ['www.phind.com'], re: /(^|[/.])phind\.com/,
      input: 'textarea', send: 'button[type="submit"]', stop: '' },

    // ---- Asia ----
    { g: 'Asia', name: 'Qwen', url: 'https://chat.qwen.ai/', hosts: ['chat.qwen.ai'], re: /(^|[/.])chat\.qwen\.ai/,
      input: 'textarea#chat-input', send: '#send-message-button', stop: '' },
    { g: 'Asia', name: 'Kimi', url: 'https://www.kimi.com/', hosts: ['www.kimi.com', 'kimi.moonshot.cn'], re: /(^|[/.])(kimi\.com|kimi\.moonshot\.cn)/,
      input: '.chat-input-editor[contenteditable="true"]', send: '.send-button', stop: '' },
    { g: 'Asia', name: 'Z.ai (GLM)', url: 'https://chat.z.ai/', hosts: ['chat.z.ai'], re: /(^|[/.])chat\.z\.ai/,
      input: '#chat-input', send: '#send-message-button', stop: '' },
    { g: 'Asia', name: 'MiniMax', url: 'https://chat.minimax.io/', hosts: ['chat.minimax.io', 'agent.minimax.io'], re: /(chat|agent)\.minimax\.io/,
      input: 'textarea,div[contenteditable="true"]', send: '', stop: '' },
    { g: 'Asia', name: 'Doubao', url: 'https://www.doubao.com/chat/', hosts: ['www.doubao.com'], re: /(^|[/.])doubao\.com/,
      input: 'textarea[data-testid="chat_input_input"],textarea', send: '#flow-end-msg-send,button[data-testid="chat_input_send_button"]', stop: '' },
    { g: 'Asia', name: 'Yuanbao', url: 'https://yuanbao.tencent.com/chat', hosts: ['yuanbao.tencent.com'], re: /yuanbao\.tencent\.com/,
      input: '.ql-editor[contenteditable="true"]', send: '#yuanbao-send-btn,[class*="send-btn"]', stop: '' },
    { g: 'Asia', name: 'ERNIE Bot', url: 'https://yiyan.baidu.com/', hosts: ['yiyan.baidu.com'], re: /yiyan\.baidu\.com/,
      input: 'div[contenteditable="true"],textarea', send: '', stop: '' },

    // ---- Local (needs a one-time Allow) ----
    { g: 'Local', name: 'Local UI (Open WebUI / LibreChat)', url: 'http://localhost:3000/', hosts: [], re: /(^|[/.])(localhost|127\.0\.0\.1)[:/]/,
      input: '#chat-input,#prompt-textarea', send: '#send-message-button,button[data-testid="send-button"]', stop: 'button[aria-label*="Stop"]' },
  ];

  // Match an http(s) URL (string) to a site. Tests "host + port + path" so path-scoped sites work.
  function siteFor(url) {
    let k = '';
    try {
      const u = new URL(url);
      k = u.host + u.pathname + u.search;
    } catch {
      k = String(url || '');
    }
    return SITES.find((s) => s.re.test(k));
  }

  const api = { SITES, siteFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ConduitSites = api;
})(typeof window !== 'undefined' ? window : globalThis);
