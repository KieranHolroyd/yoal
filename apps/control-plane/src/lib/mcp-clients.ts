/**
 * How to connect each common AI app to this install's MCP server: the steps, commands and config
 * files behind Settings → Connected apps → Connect an AI. The docs page
 * (`packages/docs/content/clients/connect-an-ai.md`) tells the same story with an example address,
 * and `mcp-clients.test.ts` fails when a snippet here is missing there.
 *
 * Every step was checked against the vendor's own documentation (`docsUrl`) on 2026-12-29. These
 * products rename menus often: when one changes, change it here and on the docs page. Muse and Grok
 * Bot (2026-12-31) are set up by asking them in a chat, which their vendors do not spell out: those
 * steps follow what other MCP vendors document for them, and both guides say so.
 */

export type McpClientKind = 'terminal' | 'editor' | 'chat' | 'agent' | 'other';

export interface McpStep {
	/** Plain text; `**bold**` marks a label on screen and backticks mark code. */
	text: string;
	code?: { label: string; lang: string; value: string };
}

export interface McpClient {
	id: string;
	name: string;
	/** What it covers, or the name people still know it by. */
	detail: string;
	kind: McpClientKind;
	/** Opens the app with the server filled in. The person still confirms there. */
	install?: { label: string; href: string };
	steps: McpStep[];
	/** Limits worth knowing before starting: plans, regions, who may add a server. */
	note?: string;
	/**
	 * The vendor's own servers call Yoal, not the person's computer, so the address has to be
	 * reachable from the internet.
	 */
	hosted?: boolean;
	/** It cannot sign in with OAuth, so the person makes an API key for it first (D540). */
	needsKey?: boolean;
	docsUrl?: string;
}

export const MCP_CLIENT_KINDS: Array<{ kind: McpClientKind; label: string }> = [
	{ kind: 'chat', label: 'Chat apps' },
	{ kind: 'agent', label: 'Always-on agents' },
	{ kind: 'terminal', label: 'Terminal agents' },
	{ kind: 'editor', label: 'Editors' },
	{ kind: 'other', label: 'Anything else' }
];

/** The name the server gets inside each client. */
export const MCP_SERVER_NAME = 'yoal';

/** Something harmless to ask first: it answers with the account, role and permissions. */
export const MCP_TEST_PROMPT = 'Which Yoal permissions does this connection have?';

/** A first automation for an always-on agent: it works from a cursor, so nothing is handled twice. */
export const MCP_AUTOMATION_PROMPT =
	'Every hour, use Yoal to list the emails received since your last check. Tell me about each one that needs an answer, with who sent it and what they want. Do not reply to any of them.';

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** UTF-8 safe base64, in the browser and on the server. */
function base64(text: string): string {
	return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}

const shell = (value: string) => ({ label: 'terminal', lang: 'shell', value });

const APPROVE =
	'Your browser opens Yoal. Sign in, choose what it may do, then select **Allow access**.';

export function mcpClients(url: string): McpClient[] {
	const name = MCP_SERVER_NAME;
	return [
		{
			id: 'claude',
			name: 'Claude',
			detail: 'Web, desktop and mobile',
			kind: 'chat',
			hosted: true,
			steps: [
				{
					text: 'Open the connectors page at `claude.ai/customize/connectors`, select **Add**, then **Add custom connector**.'
				},
				{
					text: 'Paste the address and select **Continue**. Keep the sign-in choice marked **Detected**, then select **Add**.',
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{ text: `Select **Connect** on the new connector. ${APPROVE}` }
			],
			note: 'The Free plan allows one custom connector. On Team and Enterprise, an owner adds it first under **Organization settings → Connectors**, and each member then selects **Connect**.',
			docsUrl: 'https://claude.com/docs/connectors/custom/remote-mcp'
		},
		{
			id: 'chatgpt',
			name: 'ChatGPT',
			detail: 'Web',
			kind: 'chat',
			hosted: true,
			steps: [
				{ text: 'Open **Plugins**, select the plus button, then **Add custom MCP server**.' },
				{
					text: 'Name it Yoal and paste the address under **Connection**. For authentication, choose OAuth.',
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{
					text: 'Tick **I understand and want to continue**, then select **Create as a plugin**.'
				},
				{ text: APPROVE },
				{ text: 'Start a new conversation, type `@` and pick the plugin.' }
			],
			note: 'OpenAI documents this for Business, Enterprise and Edu workspaces. On Business, only admins and owners can add a server; on Enterprise and Edu, an admin can let chosen members do it.',
			docsUrl:
				'https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt'
		},
		{
			id: 'gemini',
			name: 'Gemini',
			detail: 'Web, then mobile',
			kind: 'chat',
			hosted: true,
			steps: [
				{
					text: 'On a computer, open `gemini.google.com` and go to **Settings → Connected Apps**.'
				},
				{
					text: 'Under **Custom apps**, follow the link to add one, paste the address and select **Next**.',
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{ text: APPROVE }
			],
			note: 'Google limits custom apps to personal accounts of adults in the US, in English, with History turned on. Work and school accounts cannot add one.',
			docsUrl: 'https://support.google.com/gemini/answer/17209137'
		},
		{
			id: 'grok',
			name: 'Grok',
			detail: 'grok.com',
			kind: 'chat',
			hosted: true,
			steps: [
				{ text: 'Open `grok.com/connectors`, select **New Connector**, then **Custom**.' },
				{
					text: 'Paste the address.',
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{ text: APPROVE }
			],
			note: 'On Business and Enterprise, a team admin has to provision the connector in the cloud console first.',
			docsUrl: 'https://docs.grok.com/grok/connectors'
		},
		{
			id: 'perplexity',
			name: 'Perplexity',
			detail: 'Web',
			kind: 'chat',
			hosted: true,
			steps: [
				{
					text: 'Open **Plugins**, select **Add custom**, then **Add MCP connector**, and choose **Remote**.'
				},
				{
					text: 'Name it Yoal and paste the address. Under **Advanced**, set **Authentication** to **OAuth** and **Transport** to **Streamable HTTP**.',
					code: { label: 'MCP server URL', lang: 'text', value: url }
				},
				{ text: 'Tick the acknowledgement and select **Add as plugin**.' },
				{ text: APPROVE }
			],
			note: 'In an organisation, an administrator has to let members add custom connectors first.',
			docsUrl:
				'https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors'
		},
		{
			id: 'mistral',
			name: 'Mistral',
			detail: 'Vibe, was Le Chat',
			kind: 'chat',
			hosted: true,
			steps: [
				{
					text: 'Open the **Connectors** page, select **+ Add Connector**, then the **Custom MCP Connector** tab.'
				},
				{
					text: `Enter \`${name}\` as the connector name (no spaces) and paste the address, then select **Connect**.`,
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{ text: APPROVE }
			],
			note: 'Only an administrator can add a connector. On Free, Pro and Max, that is the account owner.',
			docsUrl: 'https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors'
		},
		{
			id: 'grok-bot',
			name: 'Grok Bot',
			detail: 'xAI’s always-on agent',
			kind: 'agent',
			hosted: true,
			steps: [
				{
					text: 'In a chat with your Bot, ask it to add the server.',
					code: {
						label: 'message',
						lang: 'text',
						value: `Add a custom MCP server called ${name} at ${url}`
					}
				},
				{ text: `Use the sign-in link it answers with. ${APPROVE}` },
				{
					text: 'Then describe what it should do on a schedule. For mail, allow `email:inbox` when you approve it, and ask for something like this:',
					code: { label: 'message', lang: 'text', value: MCP_AUTOMATION_PROMPT }
				}
			],
			note: 'xAI documents what Grok Bot supports, but not each step, so the wording on screen may differ. A step that needs your approval, such as sending an email, waits for you in the chat.',
			docsUrl: 'https://docs.grok.com/grok-bot/mcp'
		},
		{
			id: 'muse',
			name: 'Muse',
			detail: 'Meta’s personal agent',
			kind: 'agent',
			hosted: true,
			needsKey: true,
			steps: [
				{
					text: 'Create an API key under **Settings → API keys**, with only the permissions Muse needs. To read mail, that is `email:read` and `email:inbox`.'
				},
				{
					text: 'In a new chat, ask Muse to build the connector. Do not put the key in this message.',
					code: {
						label: 'message',
						lang: 'text',
						value: `Build a custom connector to my Yoal MCP server. The address is ${url} and it uses streamable HTTP. It needs an Authorization header: ask me for the value in your secure prompt. Then list its tools and save it as a skill.`
					}
				},
				{
					text: 'Muse asks for the header value in a separate, secure window. Enter `Bearer`, a space and your key.',
					code: { label: 'Authorization', lang: 'text', value: 'Bearer yoal_…' }
				},
				{
					text: 'Then describe what it should do, for example:',
					code: { label: 'message', lang: 'text', value: MCP_AUTOMATION_PROMPT }
				}
			],
			note: 'Meta has not published steps for adding your own server, so the wording on screen may differ. Never paste the key into the chat itself. To cut Muse off, delete the key.'
		},
		{
			id: 'claude-code',
			name: 'Claude Code',
			detail: 'Command line',
			kind: 'terminal',
			steps: [
				{
					text: 'Add the server. `--scope user` makes it available in every folder.',
					code: shell(`claude mcp add --scope user --transport http ${name} ${url}`)
				},
				{
					text: `Sign in. ${APPROVE}`,
					code: shell(`claude mcp login ${name}`)
				},
				{ text: 'Start a new session. `/mcp` inside Claude Code shows the connection.' }
			],
			docsUrl: 'https://code.claude.com/docs/en/mcp'
		},
		{
			id: 'codex',
			name: 'Codex',
			detail: 'Command line, IDE and desktop',
			kind: 'terminal',
			steps: [
				{
					text: `Add the server. Codex starts signing in by itself. ${APPROVE}`,
					code: shell(`codex mcp add ${name} --url ${url}`)
				},
				{
					text: 'If you closed the browser too early, sign in again.',
					code: shell(`codex mcp login ${name}`)
				},
				{
					text: 'The command line, the IDE extension and the ChatGPT desktop app share this setting. To write it by hand:',
					code: {
						label: '~/.codex/config.toml',
						lang: 'toml',
						value: `[mcp_servers.${name}]\nurl = "${url}"`
					}
				}
			],
			docsUrl: 'https://learn.chatgpt.com/docs/extend/mcp?surface=cli'
		},
		{
			id: 'copilot-cli',
			name: 'Copilot CLI',
			detail: 'GitHub Copilot in the terminal',
			kind: 'terminal',
			steps: [
				{
					text: 'Add the server.',
					code: shell(`copilot mcp add --transport http ${name} ${url}`)
				},
				{
					text: `Start \`copilot\` and sign in. ${APPROVE}`,
					code: { label: 'inside copilot', lang: 'text', value: `/mcp auth ${name}` }
				}
			],
			docsUrl:
				'https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers'
		},
		{
			id: 'opencode',
			name: 'OpenCode',
			detail: 'Command line and desktop',
			kind: 'terminal',
			steps: [
				{
					text: 'Add the server for every project.',
					code: shell(`opencode mcp add ${name} --global --url ${url}`)
				},
				{
					text: `Sign in. ${APPROVE}`,
					code: shell(`opencode mcp auth ${name}`)
				},
				{
					text: 'To write it by hand instead (OpenCode 2):',
					code: {
						label: '~/.config/opencode/opencode.json',
						lang: 'json',
						value: json({ mcp: { servers: { [name]: { type: 'remote', url } } } })
					}
				}
			],
			docsUrl: 'https://opencode.ai/docs/mcp-servers/'
		},
		{
			id: 'antigravity',
			name: 'Antigravity',
			detail: 'App and CLI, replaces Gemini CLI',
			kind: 'terminal',
			steps: [
				{
					text: 'Add the server from a terminal.',
					code: shell(`agy mcp add --type http ${name} ${url}`)
				},
				{
					text: 'Run `/mcp`, choose the server marked **[Auth Needed]**, press Enter and select **Authenticate**.'
				},
				{ text: `${APPROVE} Then paste the code it shows you back into the terminal.` },
				{
					text: 'In the app instead: under **MCP Servers**, select **Add MCP Server (+)**, then **+ Custom**, paste the address, and select **Authenticate** next to the server.'
				}
			],
			docsUrl: 'https://antigravity.google/docs/mcp'
		},
		{
			id: 'vscode',
			name: 'VS Code',
			detail: 'GitHub Copilot',
			kind: 'editor',
			install: {
				label: 'Add to VS Code',
				href: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name, type: 'http', url }))}`
			},
			steps: [
				{
					text: 'Use the button above, or run **MCP: Add Server** from the Command Palette, choose **HTTP** and paste the address.',
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{ text: `The first time VS Code connects, sign in. ${APPROVE}` },
				{
					text: 'To share it with everyone who opens a repository, commit this file:',
					code: {
						label: '.vscode/mcp.json',
						lang: 'json',
						value: json({ servers: { [name]: { type: 'http', url } } })
					}
				}
			],
			note: 'On Copilot Business and Enterprise, an organisation policy decides whether MCP servers are allowed.',
			docsUrl: 'https://code.visualstudio.com/docs/agent-customization/mcp-servers'
		},
		{
			id: 'grok-build',
			name: 'Grok Build',
			detail: 'Was Cursor',
			kind: 'editor',
			install: {
				label: 'Add to Grok Build',
				href: `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(name)}&config=${encodeURIComponent(base64(JSON.stringify({ url })))}`
			},
			steps: [
				{
					text: 'Use the button above, or add the server to this file. It still has its Cursor name.',
					code: {
						label: '~/.cursor/mcp.json',
						lang: 'json',
						value: json({ mcpServers: { [name]: { url } } })
					}
				},
				{ text: `Open **Customize** in the sidebar, find \`${name}\` and sign in. ${APPROVE}` },
				{
					text: 'In the Grok Build terminal app, this adds it too:',
					code: shell(`grok mcp add --transport http ${name} ${url}`)
				}
			],
			docsUrl: 'https://docs.grok.com/build/agents-window/mcp'
		},
		{
			id: 'devin',
			name: 'Devin',
			detail: 'CLI and desktop, was Windsurf',
			kind: 'editor',
			steps: [
				{
					text: 'Add the server for every project.',
					code: shell(`devin mcp add -s user ${name} ${url}`)
				},
				{
					text: `Sign in. ${APPROVE}`,
					code: shell(`devin mcp login ${name}`)
				},
				{
					text: 'To write it by hand instead (on Windows, `%APPDATA%\\devin\\mcp_config.json`):',
					code: {
						label: '~/.config/devin/mcp_config.json',
						lang: 'json',
						value: json({ mcpServers: { [name]: { url } } })
					}
				}
			],
			docsUrl: 'https://docs.devin.ai/cli/extensibility/mcp/configuration'
		},
		{
			id: 'zed',
			name: 'Zed',
			detail: 'Agent panel',
			kind: 'editor',
			steps: [
				{
					text: 'Open **Settings → AI → MCP Servers**, select **Add Server**, then **Add Remote Server**. It adds this to your settings file:',
					code: {
						label: 'settings.json',
						lang: 'json',
						value: json({ context_servers: { [name]: { url } } })
					}
				},
				{ text: `Zed asks you to authenticate. ${APPROVE}` },
				{ text: 'The dot next to the server turns green once it is connected.' }
			],
			docsUrl: 'https://zed.dev/docs/ai/mcp'
		},
		{
			id: 'other',
			name: 'Another app',
			detail: 'Any MCP client',
			kind: 'other',
			steps: [
				{
					text: 'If the app takes a remote server, choose **Streamable HTTP** and OAuth, and give it the address. There is no client ID or secret to fill in: the app registers itself.',
					code: { label: 'server URL', lang: 'text', value: url }
				},
				{
					text: 'Many apps read a file in this shape. The name of the file and the `type` value differ, so check the app’s own docs.',
					code: {
						label: 'mcp.json',
						lang: 'json',
						value: json({ mcpServers: { [name]: { type: 'http', url } } })
					}
				},
				{
					text: 'If the app only runs local commands, the `mcp-remote` bridge does the signing in. It needs Node.js 18 or later.',
					code: {
						label: 'mcp.json',
						lang: 'json',
						value: json({
							mcpServers: { [name]: { command: 'npx', args: ['-y', 'mcp-remote', url] } }
						})
					}
				},
				{ text: APPROVE }
			],
			note: 'If the app cannot sign in with OAuth, create an API key under **Settings → API keys** and have the app send it as the header `Authorization: Bearer yoal_…`.'
		}
	];
}

/** `**bold**` and `` `code` `` split out of a step, so a page can draw them without HTML strings. */
export type McpTextPart = { kind: 'text' | 'bold' | 'code'; value: string };

export function mcpTextParts(text: string): McpTextPart[] {
	return text
		.split(/(\*\*[^*]+\*\*|`[^`]+`)/)
		.filter(Boolean)
		.map((part) => {
			if (part.startsWith('**')) return { kind: 'bold', value: part.slice(2, -2) };
			if (part.startsWith('`')) return { kind: 'code', value: part.slice(1, -1) };
			return { kind: 'text', value: part };
		});
}
