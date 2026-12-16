/**
 * Rewrite docs/openapi.json from the route registry (docs/API.md §OpenAPI, D342). Run after an
 * intended API change: `bun run openapi:snapshot`. `openapi.test.ts` fails until it is current.
 */
import { generateOpenApiDocument } from '../src/openapi.ts';

const target = new URL('../../../docs/openapi.json', import.meta.url);
await Bun.write(target, `${JSON.stringify(generateOpenApiDocument(), null, '\t')}\n`);
console.log(`wrote ${target.pathname}`);
