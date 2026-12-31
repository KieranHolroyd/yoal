---
title: Connect an AI
description: Step-by-step setup for Claude, ChatGPT, Gemini, Grok Bot, Muse, Claude Code, Codex, VS Code, Grok Build and other AI apps.
---

Any AI app that supports remote MCP servers can work with Yoal: read logs, check on databases, deploy a site. This page has the steps for the common ones. The dashboard shows the same guides with your own address already filled in, under **Settings → Connected apps → Connect an AI**. For what a connected app may do, and every tool it gets, see [MCP](/clients/mcp).

## Before you start

- Your MCP address is your control plane's address with `/mcp` added, for example `https://control.example.com/mcp`. Replace `control.example.com` in every example below with your own.
- Yoal needs a domain and HTTPS. An install reached by IP address over plain HTTP has no MCP server.
- Most apps need no key, client ID or secret. The app registers itself, your browser opens Yoal, and you sign in and choose what to allow. An app that cannot sign in that way, such as Muse, uses an [API key](#with-an-api-key).
- Chat apps such as Claude and ChatGPT, and always-on agents such as Grok Bot and Muse, connect from their vendor's servers, so your control plane must be reachable from the internet. Terminal agents and editors connect from your own computer, so a private network is enough.

> [!TIP]
> On the consent screen, select **Read only** to let an app look things up without changing your apps, data or settings. It can still create dashboards, edit the ones you made and cancel bulk operations you started. **Select all** ticks every permission, including the destructive ones. You can change your mind later: disconnect the app and connect it again.

Vendors rename their menus often. If a step no longer matches, look for "MCP server", "connector" or "custom app" in the app's settings.

## Chat apps

### Claude

For Claude on the web, on the desktop and on mobile. You set it up once, on the web or desktop.

1. Open the connectors page at `claude.ai/customize/connectors`, select **Add**, then **Add custom connector**.
2. Paste `https://control.example.com/mcp` and select **Continue**. Keep the sign-in choice marked **Detected**, then select **Add**.
3. Select **Connect** on the new connector and approve it in Yoal.

The Free plan allows one custom connector. On Team and Enterprise, an owner adds it first under **Organization settings → Connectors**, and each member then selects **Connect**.

### ChatGPT

1. Open **Plugins**, select the plus button, then **Add custom MCP server**.
2. Name it, paste `https://control.example.com/mcp` under **Connection**, and choose OAuth.
3. Tick **I understand and want to continue**, then select **Create as a plugin**.
4. Approve it in Yoal.
5. Start a new conversation, type `@` and pick the plugin.

OpenAI documents this for Business, Enterprise and Edu workspaces. On Business, only admins and owners can add a server. On Enterprise and Edu, an admin can let chosen members do it.

### Gemini

1. On a computer, open `gemini.google.com` and go to **Settings → Connected Apps**.
2. Under **Custom apps**, follow the link to add one, paste `https://control.example.com/mcp` and select **Next**.
3. Approve it in Yoal. It then works in the mobile app too.

Google limits custom apps to personal accounts of adults in the US, in English, with History turned on.

### Grok

1. Open `grok.com/connectors`, select **New Connector**, then **Custom**.
2. Paste `https://control.example.com/mcp`.
3. Approve it in Yoal.

On Business and Enterprise, a team admin has to provision the connector first.

### Perplexity

1. Open **Plugins**, select **Add custom**, then **Add MCP connector**, and choose **Remote**.
2. Name it and paste `https://control.example.com/mcp`. Under **Advanced**, set **Authentication** to **OAuth** and **Transport** to **Streamable HTTP**.
3. Tick the acknowledgement, select **Add as plugin** and approve it in Yoal.

In an organisation, an administrator has to let members add custom connectors first.

### Mistral

For Mistral's Vibe, which was called Le Chat.

1. Open the **Connectors** page, select **+ Add Connector**, then the **Custom MCP Connector** tab.
2. Enter `yoal` as the connector name, paste `https://control.example.com/mcp` and select **Connect**.
3. Approve it in Yoal.

Only an administrator can add a connector. On Free, Pro and Max, that is the account owner.

## Always-on agents

These run on their vendor's servers and work on a schedule, so they suit jobs such as going through new mail every hour. Give them only the permissions the job needs. See [automations that read email](#automations-that-read-email) before you let one near an inbox.

Neither vendor documents every step for adding your own server, so these follow what other MCP vendors describe, and the wording on screen may differ.

### Grok Bot

1. In a chat with your Bot, ask it to add the server:

   ```text
   Add a custom MCP server called yoal at https://control.example.com/mcp
   ```

2. Use the sign-in link it answers with, and approve it in Yoal. To let it read mail, tick `email:inbox`.
3. Describe what it should do on a schedule, for example:

   ```text
   Every hour, use Yoal to list the emails received since your last check. Tell me about each one that needs an answer, with who sent it and what they want. Do not reply to any of them.
   ```

A step that needs your approval, such as sending an email, waits for you in the chat.

### Muse

Meta's Muse has no form for adding a server. It builds a connector when you ask for one, and it connects with an API key.

1. Create a key under **Settings → API keys** with only the permissions Muse needs. To read mail, that is `email:read` and `email:inbox`.
2. In a new chat, ask for the connector. Do not put the key in this message:

   ```text
   Build a custom connector to my Yoal MCP server. The address is https://control.example.com/mcp and it uses streamable HTTP. It needs an Authorization header: ask me for the value in your secure prompt. Then list its tools and save it as a skill.
   ```

3. Muse asks for the header value in a separate, secure window. Enter `Bearer`, a space and your key:

   ```text
   Bearer yoal_…
   ```

4. Describe what it should do, as in the Grok Bot example above:

   ```text
   Every hour, use Yoal to list the emails received since your last check. Tell me about each one that needs an answer, with who sent it and what they want. Do not reply to any of them.
   ```

Never paste the key into the chat itself. To cut Muse off, delete the key.

### Automations that read email

Anyone can send you an email, and an agent reads what they wrote. A message can try to talk the agent into something: forward this, open that link, send me the code. Yoal marks a sender's words as untrusted and leaves suspected spam out, but that lowers the risk rather than removing it.

- Use a separate address on a separate subdomain for the automation, such as `orders@in.example.com`, and keep password resets and sign-in codes away from that organisation's domains. A connection with `email:inbox` can read every message the organisation received, not only one address.
- Give the agent `email:read` and `email:inbox`, and nothing that changes your apps or data.
- Leave out `email:send` unless it has to write mail. Over MCP, Yoal asks for a confirmation of every message, and it is up to the app to put that question to you. An API key with `email:send` also works with the REST API, which does not ask.

The agent picks up new mail with a cursor: `list_received_emails` returns `nextAfter`, and passing that as `after` next time gives only what came in since. Opening a message in the dashboard doesn't make the agent miss it.

## Terminal agents

### Claude Code

```sh
claude mcp add --scope user --transport http yoal https://control.example.com/mcp
claude mcp login yoal
```

`--scope user` makes it available in every folder. Start a new session afterwards; `/mcp` inside Claude Code shows the connection.

### Codex

The first command starts signing in by itself. Run the second if you closed the browser too early.

```sh
codex mcp add yoal --url https://control.example.com/mcp
codex mcp login yoal
```

The command line, the IDE extension and the ChatGPT desktop app share this setting. To write it by hand, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.yoal]
url = "https://control.example.com/mcp"
```

### Copilot CLI

```sh
copilot mcp add --transport http yoal https://control.example.com/mcp
```

Then start `copilot` and sign in:

```text
/mcp auth yoal
```

### OpenCode

```sh
opencode mcp add yoal --global --url https://control.example.com/mcp
opencode mcp auth yoal
```

To write it by hand instead, OpenCode 2 reads this from `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "yoal": {
        "type": "remote",
        "url": "https://control.example.com/mcp"
      }
    }
  }
}
```

### Antigravity

For Google's Antigravity app and its command line, which replaces Gemini CLI for most people.

```sh
agy mcp add --type http yoal https://control.example.com/mcp
```

Run `/mcp`, choose the server marked **[Auth Needed]**, press Enter and select **Authenticate**. Approve it in Yoal, then paste the code it shows you back into the terminal.

In the app instead: under **MCP Servers**, select **Add MCP Server (+)**, then **+ Custom**, paste the address, and select **Authenticate** next to the server.

## Editors

### VS Code

For GitHub Copilot in VS Code. The dashboard's guide has an **Add to VS Code** button. By hand, run **MCP: Add Server** from the Command Palette, choose **HTTP** and paste the address. Your browser opens Yoal the first time VS Code connects.

To share the server with everyone who opens a repository, commit `.vscode/mcp.json`:

```json
{
  "servers": {
    "yoal": {
      "type": "http",
      "url": "https://control.example.com/mcp"
    }
  }
}
```

On Copilot Business and Enterprise, an organisation policy decides whether MCP servers are allowed.

### Grok Build

Grok Build was called Cursor, and still uses Cursor's file names. The dashboard's guide has an **Add to Grok Build** button. By hand, add this to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "yoal": {
      "url": "https://control.example.com/mcp"
    }
  }
}
```

Then open **Customize** in the sidebar, find `yoal` and sign in. In the Grok Build terminal app, this adds it too:

```sh
grok mcp add --transport http yoal https://control.example.com/mcp
```

### Devin

For the Devin CLI and Devin Desktop, which was called Windsurf.

```sh
devin mcp add -s user yoal https://control.example.com/mcp
devin mcp login yoal
```

To write it by hand instead, add this to `~/.config/devin/mcp_config.json` (on Windows, `%APPDATA%\devin\mcp_config.json`):

```json
{
  "mcpServers": {
    "yoal": {
      "url": "https://control.example.com/mcp"
    }
  }
}
```

### Zed

Open **Settings → AI → MCP Servers**, select **Add Server**, then **Add Remote Server**. It adds this to your settings file:

```json
{
  "context_servers": {
    "yoal": {
      "url": "https://control.example.com/mcp"
    }
  }
}
```

Zed asks you to authenticate. The dot next to the server turns green once it is connected.

## Another app

If the app takes a remote server, choose Streamable HTTP and OAuth, and give it the address. Many apps read a file in this shape. The name of the file and the `type` value differ, so check the app's own docs.

```json
{
  "mcpServers": {
    "yoal": {
      "type": "http",
      "url": "https://control.example.com/mcp"
    }
  }
}
```

If the app only runs local commands, the `mcp-remote` bridge does the signing in. It needs Node.js 18 or later.

```json
{
  "mcpServers": {
    "yoal": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://control.example.com/mcp"
      ]
    }
  }
}
```

### With an API key

If the app cannot sign in with OAuth, create a key under **Settings → API keys** and have the app send it as a header:

```text
Authorization: Bearer yoal_…
```

A key can do less over MCP than a signed-in app: it never reveals credentials, and it cannot create service accounts or change who has access. The organisation's rules for MCP connections apply to keys too. See [connecting with an API key](/clients/mcp#connecting-with-an-api-key).

## Check it works

Ask the app this first. It changes nothing:

```text
Which Yoal permissions does this connection have?
```

It should answer with your account, your role and the permissions you approved. If it does not:

- **The app says it cannot reach the server.** Open the address in a browser. An `Unauthorized` or "missing authorization header" answer means Yoal is reachable, and the app has to sign in.
- **Yoal says the API key was not accepted.** It is mistyped, revoked, expired or limited to other addresses. The header must be `Authorization`, with the value `Bearer`, a space and the key.
- **Yoal says the organisation does not allow new connections.** An admin has blocked them in the token policy, under **Settings → People & access → Single sign-on**.
- **The app cannot register.** The operator has set `YOAL_MCP_ALLOW_DCR=0`, and this app does not publish its own identity. See [how authorization works](/clients/mcp#how-authorization-works).
- **The app can sign in but a tool is missing.** The connection was not given that permission. Disconnect it under **Settings → Connected apps**, connect it again and tick the permission.
