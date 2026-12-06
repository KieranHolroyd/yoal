/**
 * Copy-paste request examples for every gateway task (docs/AI.md §4.1). Chat, embeddings and
 * audio use the OpenAI SDKs unchanged; Yoal's own routes (`/read`, `/images/detect`, `/rerank`)
 * use plain HTTP.
 */
export type SnippetLang = 'curl' | 'javascript' | 'python';

export interface SnippetInput {
	baseUrl: string;
	model: string;
	task: string;
	prompt: string;
}

const KEY = '$YOAL_AI_KEY';

interface Shape {
	path: string;
	body: Record<string, unknown> | null;
	/** Multipart upload (audio) instead of JSON. */
	file?: { field: string; name: string };
	/** Binary response (speech). */
	binary?: string;
}

function shape({ model, task, prompt }: SnippetInput): Shape {
	switch (task) {
		case 'embed':
			return { path: '/embeddings', body: { model, input: [prompt] } };
		case 'rerank':
			return {
				path: '/rerank',
				body: { model, query: prompt, documents: ['First passage', 'Second passage'] }
			};
		case 'moderate':
			return {
				path: '/moderations',
				body: {
					model,
					input: [{ type: 'image_url', image_url: { url: 'https://example.com/photo.jpg' } }]
				}
			};
		case 'detect':
			return {
				path: '/images/detect',
				body: { model, input: { url: 'https://example.com/photo.jpg' } }
			};
		case 'read':
			return {
				path: '/read',
				body: {
					model,
					input: { url: 'https://example.com/invoice.pdf' },
					output: ['text', 'markdown']
				}
			};
		case 'transcribe':
			return {
				path: '/audio/transcriptions',
				body: { model },
				file: { field: 'file', name: 'meeting.mp3' }
			};
		case 'speak':
			return {
				path: '/audio/speech',
				body: { model, input: prompt, voice: 'af_heart' },
				binary: 'speech.wav'
			};
		default:
			return {
				path: '/chat/completions',
				body: { model, messages: [{ role: 'user', content: prompt }] }
			};
	}
}

function curl(input: SnippetInput): string {
	const s = shape(input);
	const lines = [`curl ${input.baseUrl}${s.path} \\`, `  -H "Authorization: Bearer ${KEY}" \\`];
	if (s.file) {
		lines.push(`  -F model=${input.model} \\`, `  -F ${s.file.field}=@${s.file.name}`);
	} else {
		lines.push(
			`  -H "Content-Type: application/json" \\`,
			`  -d '${JSON.stringify(s.body)}'${s.binary ? ` \\\n  -o ${s.binary}` : ''}`
		);
	}
	return lines.join('\n');
}

const indent = (text: string, by: string) => text.split('\n').join(`\n${by}`);

function javascript(input: SnippetInput): string {
	const s = shape(input);
	const client = `import OpenAI from 'openai';\n\nconst ai = new OpenAI({\n  baseURL: '${input.baseUrl}',\n  apiKey: process.env.YOAL_AI_KEY,\n});\n\n`;
	const prompt = JSON.stringify(input.prompt);
	switch (input.task) {
		case 'chat':
			return `${client}const stream = await ai.chat.completions.create({\n  model: '${input.model}',\n  messages: [{ role: 'user', content: ${prompt} }],\n  stream: true,\n});\nfor await (const chunk of stream) {\n  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');\n}`;
		case 'embed':
			return `${client}const { data } = await ai.embeddings.create({\n  model: '${input.model}',\n  input: [${prompt}],\n});\nconsole.log(data[0].embedding.length);`;
		case 'moderate':
			return `${client}const { results } = await ai.moderations.create({\n  model: '${input.model}',\n  input: [{ type: 'image_url', image_url: { url: 'https://example.com/photo.jpg' } }],\n});\nconsole.log(results[0].flagged, results[0].category_scores);`;
		case 'transcribe':
			return `import fs from 'node:fs';\n${client}const text = await ai.audio.transcriptions.create({\n  model: '${input.model}',\n  file: fs.createReadStream('meeting.mp3'),\n});\nconsole.log(text.text);`;
		case 'speak':
			return `import fs from 'node:fs';\n${client}const audio = await ai.audio.speech.create({\n  model: '${input.model}',\n  input: ${prompt},\n  voice: 'af_heart',\n});\nfs.writeFileSync('speech.wav', Buffer.from(await audio.arrayBuffer()));`;
		default:
			return `const res = await fetch('${input.baseUrl}${s.path}', {\n  method: 'POST',\n  headers: {\n    Authorization: \`Bearer \${process.env.YOAL_AI_KEY}\`,\n    'Content-Type': 'application/json',\n  },\n  body: JSON.stringify(${indent(JSON.stringify(s.body, null, 2), '  ')}),\n});\nconsole.log(await res.json());`;
	}
}

function python(input: SnippetInput): string {
	const s = shape(input);
	const client = `import os\nfrom openai import OpenAI\n\nai = OpenAI(base_url="${input.baseUrl}", api_key=os.environ["YOAL_AI_KEY"])\n\n`;
	const prompt = JSON.stringify(input.prompt);
	switch (input.task) {
		case 'chat':
			return `${client}stream = ai.chat.completions.create(\n    model="${input.model}",\n    messages=[{"role": "user", "content": ${prompt}}],\n    stream=True,\n)\nfor chunk in stream:\n    print(chunk.choices[0].delta.content or "", end="")`;
		case 'embed':
			return `${client}res = ai.embeddings.create(model="${input.model}", input=[${prompt}])\nprint(len(res.data[0].embedding))`;
		case 'moderate':
			return `${client}res = ai.moderations.create(\n    model="${input.model}",\n    input=[{"type": "image_url", "image_url": {"url": "https://example.com/photo.jpg"}}],\n)\nprint(res.results[0].flagged)`;
		case 'transcribe':
			return `${client}with open("meeting.mp3", "rb") as f:\n    text = ai.audio.transcriptions.create(model="${input.model}", file=f)\nprint(text.text)`;
		case 'speak':
			return `${client}audio = ai.audio.speech.create(model="${input.model}", input=${prompt}, voice="af_heart")\naudio.write_to_file("speech.wav")`;
		default:
			return `import os\nimport requests\n\nres = requests.post(\n    "${input.baseUrl}${s.path}",\n    headers={"Authorization": f"Bearer {os.environ['YOAL_AI_KEY']}"},\n    json=${indent(JSON.stringify(s.body, null, 4), '    ')},\n)\nprint(res.json())`;
	}
}

export function snippet(lang: SnippetLang, input: SnippetInput): string {
	if (lang === 'javascript') return javascript(input);
	if (lang === 'python') return python(input);
	return curl(input);
}

export const SNIPPET_FILES: Record<SnippetLang, string> = {
	curl: 'shell',
	javascript: 'index.ts',
	python: 'main.py'
};
