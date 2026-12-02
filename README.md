# opencode-bonzai-plugin

[OpenCode V2](https://opencode.ai) plugin for [iO Bonzai](https://connect.iobonzai.com) model discovery and routing.

Queries Bonzai's `/model/info` catalog, caches the result locally for fast startup, refreshes in the background every hour, and routes each model family through its native provider API (Bedrock, Vertex, OpenAI, universal proxy, and images) for prompt caching and reasoning support.

---

## 1. Install

```sh
opencode plugin add github:jessevdp/opencode-bonzai-plugin#main
```

OR add it manually to your [OpenCode config](https://opencode.ai/docs/config#plugins):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:jessevdp/opencode-bonzai-plugin#main"],
}
```

---

## 2. Configure API Keys

Set up a global key for general use. If you also need separate keys for specific projects, see [Per-project keys](#per-project-keys).

### Global key

Choose 1 of these options:

#### Option A: Via `/connect` (recommended)

1. Run `/connect` and select **Bonzai** (or run `opencode auth login bonzai` in your terminal).
2. Leave **Project directories (optional)** blank.
3. Paste your Bonzai API key.

#### OR Option B: Via `opencode.jsonc`

Add `options.apiKey` to your global [OpenCode config](https://opencode.ai/docs/config#locations) (supports [OpenCode config variables](https://opencode.ai/docs/config#variables) like `{file:...}` and `{env:...}`):

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:jessevdp/opencode-bonzai-plugin#main",
      "options": {
        "apiKey": "{file:~/.secrets/bonzai-global}",
      },
    },
  ],
}
```

#### OR Option C: Via environment variable

```sh
export BONZAI_API_KEY="sk-..."
```

Used as a fallback when no global key is configured.

---

### Per-project keys

Every key has the same shape: an **API key** plus optional **project directories**. A key with no project directories is a [global key](#global-key); a key with project directories only applies inside matching directories (including subdirectories and git worktrees). When multiple keys match, the most specific path wins.

Choose 1 of these options (or combine them):

#### Option A: Via `/connect` (recommended)

1. Run `/connect` and select **Bonzai** (or run `opencode auth login bonzai` in your terminal).
2. In **Project directories (optional)**, enter 1 or more comma-separated paths:
   - Blank: adds a [global key](#global-key)
   - Single path: `~/projects/acme` (matches `~/projects/acme`, subdirectories, and git worktrees)
   - Multiple paths: `~/projects/acme, ~/projects/acme-infra`
   - Glob syntax (`*` and `**`) is also supported (for example `~/projects/acme-*`).
3. Paste that project's Bonzai API key.
4. **Tip:** Open `/connect` → **Bonzai** and rename the account to match the project (for example `Bonzai - Acme`). OpenCode does not show saved directory paths in the account picker, so a clear name makes accounts easy to recognize later.

Notes:
- If you save multiple global keys, switch between them anytime with `/connect` → **Bonzai** or `opencode auth switch bonzai <name>`.
- To change a key's directories later, remove it in `/connect` → **Bonzai** (or `opencode auth logout bonzai`) and add it again.

#### OR Option B: Via `opencode.jsonc`

Add entries to `options.keys` in `~/.config/opencode/opencode.jsonc` (supports [OpenCode config variables](https://opencode.ai/docs/config#variables)):

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:jessevdp/opencode-bonzai-plugin#main",
      "options": {
        "keys": [
          {
            "apiKey": "{file:~/.secrets/bonzai-global}", // no "projects" -> global key
          },
          {
            "apiKey": "{file:~/.secrets/bonzai-acme}",
            "projects": "~/projects/acme",
          },
          {
            "apiKey": "{env:BONZAI_GLOBEX_KEY}",
            "projects": ["~/projects/globex-*"],
          },
        ],
      },
    },
  ],
}
```

You can also override the key for a single repository in its [per-project `opencode.jsonc`](https://opencode.ai/docs/config#locations) (use the exact same `"package"` string as your global config):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:jessevdp/opencode-bonzai-plugin#main",
      "options": {
        "apiKey": "{env:BONZAI_ACME_KEY}",
      },
    },
  ],
}
```

---

## 3. Models and Providers

Run `/models` inside OpenCode (or `opencode models` in your terminal) to browse available models.

| Provider | Backend | Models |
| --- | --- | --- |
| `bonzai-bedrock` | Amazon Bedrock | Claude models on AWS Bedrock (supports reasoning effort variants) |
| `bonzai-vertex` | Google Vertex AI | Claude models on Google Vertex AI |
| `bonzai-openai` | OpenAI / Azure | GPT and o-series models |
| `bonzai-universal` | OpenAI-compatible proxy | Gemini, GLM, Mistral, and other chat models |
| `bonzai-images` | Azure & Vertex image routes | Image generation models (GPT Image, Gemini image models) |

### Set a Default Model

Add `model` to `~/.config/opencode/opencode.jsonc` (or a [per-project `opencode.jsonc`](https://opencode.ai/docs/config#locations)):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "bonzai-bedrock/eu.anthropic.claude-sonnet-4-6",
}
```

### Set a Default Image Model

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "experimental": {
    "image_generate": {
      "model": "bonzai-images/gpt-image-1",
    },
  },
}
```

---

## 4. Troubleshooting

### No Bonzai models appear

1. Check saved credentials:
   ```sh
   opencode auth list
   ```
2. On a first run with a cold cache, wait a few seconds for the catalog fetch to finish, or run `/reload`.
3. Make sure you have either a [global key](#global-key) configured, or that you are running OpenCode inside a directory matched by a [per-project key](#per-project-keys).

### Changes did not take effect

Run `/reload` inside OpenCode (or `opencode reload` in your terminal) to force a full reload of configuration and plugins.

### Logs

The plugin logs:
- errors
- which key it selects for each session

Logs are written to:
- **macOS:** `tail -f "$TMPDIR/opencode-bonzai.log"`
- **Linux:** `tail -f /tmp/opencode-bonzai.log`
