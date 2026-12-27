// The assistants the user can choose, and how each one bills.

// Plan and API billing are separate choices, so nobody is charged by surprise.
export const assistants = {
  codex: {
    label: "Codex",
    billing:
      "Uses your ChatGPT plan. Plan limits and any paid overages you enabled apply.",
    login: "codex login",
    help: "Already signed in to Codex in your terminal? Just check again. Otherwise install Codex and run this.",
    note: "ChatGPT plan limits and enabled overages apply.",
  },
  "codex-api": {
    label: "Codex API",
    billing: "Pay per use. OpenAI bills your API account for every request.",
    login: "codex login --with-api-key",
    help: "Run this in a terminal and enter your key, or set CODEX_API_KEY and restart the app. Signing in with a key replaces your ChatGPT login in Codex.",
    note: "OpenAI bills your API account per use.",
  },
  claude: {
    label: "Claude",
    billing:
      "Uses your Claude plan. Plan limits and any paid overages you enabled apply.",
    login: "claude auth login",
    help: "Already signed in to Claude Code in your terminal? Just check again. Otherwise install Claude Code and run this.",
    note: "Claude plan limits and enabled overages apply.",
  },
  "claude-api": {
    label: "Claude API",
    billing: "Pay per use. Anthropic bills your API account for every request.",
    login: "claude auth login --console",
    help: "Install Claude Code, then run this in a terminal, or set ANTHROPIC_API_KEY and restart the app. Signing in this way replaces your Claude plan login in Claude Code.",
    note: "Anthropic bills your API account per use.",
  },
};

assistants.manual = {
  label: "Copy and paste",
  billing:
    "Works with any plan, including Claude Pro and Max. You paste the prompt into your own chat and bring the answer back. The app does not connect to any account.",
  note: "You choose where to paste it.",
};

export const labelOf = (name) => assistants[name]?.label ?? name;
