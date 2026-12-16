/**
 * MongoDB studio plugin end-to-end (plan 22, Phase 2 track C): the shared conformance suite plus
 * document-specific checks, against a disposable `mongo:8.0` (and `mongo:9.0` when the image is
 * present). Mirrors Yoal: a standalone `mongod`, users in the `admin` auth database.
 *
 *   YOAL_E2E_STUDIO=1 YOAL_E2E_ENGINE=docker bun test --path-ignore-patterns='spikes/**' tests/e2e/studio/mongodb.e2e.test.ts
 *
 * Without `YOAL_E2E_STUDIO=1` it registers one skipped test, so the root `bun test` stays fast.
 */
import { afterAll, beforeAll, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeConformance } from '../../../packages/studio/src/conformance.ts';
import type { StudioTarget } from '../../../packages/studio/src/driver.ts';
import { mongodbPlugin } from '../../../packages/studio/src/plugins/mongodb/index.ts';
// `mongodb` and `@yoal/contracts` resolve only inside packages/studio.
import { BSON, MongoClient } from '../../../packages/studio/src/plugins/mongodb/test-support.ts';
import { ContainerRuntime, detectEngine, freePort, waitFor } from '../lib/containers.ts';

const ROW_COUNT = 250;
const ROOT = { user: 'root', password: 'root-pw' };
const OWNER = { user: 'app_owner', password: 'owner p@ss:/?' };
const READER = { user: 'yoal_studio_ro', password: 'reader-pw' };
const COLLECTION = 'studio_items';
const VIEW = 'studio_item_names';

/** Deterministic fixture: the same `_id`s on every reset, so restored state is identical. */
const ids = Array.from({ length: ROW_COUNT }, (_, i) => new BSON.ObjectId(`64b7f0${String(i + 1).padStart(18, '0')}`));
function fixtureDocs(): BSON.Document[] {
	return ids.map((_id, i) => {
		const n = i + 1;
		return {
			_id,
			name: `item ${String(n).padStart(3, '0')}`,
			amount: BSON.Decimal128.fromString(`${n}.25`),
			big: BSON.Long.fromBigInt(BigInt(n) * 100_000_000_000_000_000n),
			data: new BSON.Binary(Buffer.from([n % 256, 0, 255])),
			meta: { even: n % 2 === 0, tags: ['a', String(n)] },
			created: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
		};
	});
}

interface Instance {
	image: string;
	version: string;
	port: number;
	name: string;
}

if (process.env.YOAL_E2E_STUDIO !== '1') {
	test.skip('mongodb studio e2e (set YOAL_E2E_STUDIO=1 to run)', () => {});
} else {
	const engine = await detectEngine();
	if (!engine) throw new Error('YOAL_E2E_STUDIO=1 needs Podman or Docker (or set YOAL_E2E_ENGINE).');
	const probe = new ContainerRuntime(engine, tmpdir());
	const hasImage = async (image: string) =>
		(await probe.exec(['image', 'inspect', image], { check: false, timeoutMs: 30_000 })).code === 0;

	const instances: Instance[] = [];
	for (const version of ['8.0', '9.0']) {
		const image = `mongo:${version}`;
		// 8.0 is required (pulled if needed); 9.0 only when the image is already present.
		if (version !== '8.0' && !(await hasImage(image))) continue;
		instances.push({ image, version, port: await freePort(), name: `studio-mongo-${version.replace('.', '')}-${process.pid}` });
	}

	let runtime: ContainerRuntime | null = null;
	let tempDir = '';
	const admins = new Map<string, MongoClient>();

	const target = (instance: Instance, who: { user: string; password: string }): StudioTarget => ({
		engine: 'mongodb',
		version: instance.version,
		host: '127.0.0.1',
		port: instance.port,
		database: 'app',
		user: who.user,
		password: who.password,
		tls: null,
	});

	const reset = async (instance: Instance) => {
		const app = admins.get(instance.name)!.db('app');
		await app.collection(COLLECTION).deleteMany({});
		await app.collection(COLLECTION).insertMany(fixtureDocs());
	};

	beforeAll(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'yoal-studio-mongo-'));
		runtime = new ContainerRuntime(engine, tempDir);
		const network = `studio-mongo-net-${runtime.runId}`;
		await runtime.createNetwork(network);
		await Promise.all(
			instances.map((instance) =>
				runtime!.runContainer({
					name: instance.name,
					image: instance.image,
					network,
					ports: [[instance.port, 27017]],
					env: { MONGO_INITDB_ROOT_USERNAME: ROOT.user, MONGO_INITDB_ROOT_PASSWORD: ROOT.password },
				}),
			),
		);
		await Promise.all(
			instances.map(async (instance) => {
				const url = `mongodb://${ROOT.user}:${ROOT.password}@127.0.0.1:${instance.port}/?authSource=admin&directConnection=true`;
				let client: MongoClient | null = null;
				await waitFor(
					instance.image,
					async () => {
						client = new MongoClient(url, { serverSelectionTimeoutMS: 2_000 });
						try {
							await client.db('admin').command({ ping: 1 });
							return true;
						} catch (error) {
							await client.close().catch(() => undefined);
							throw error;
						}
					},
					{ timeoutMs: 120_000, intervalMs: 1_000 },
				);
				const admin = client! as MongoClient;
				admins.set(instance.name, admin);
				// Yoal's shape: users live in `admin`, scoped to the app database.
				await admin.db('admin').command({ createUser: OWNER.user, pwd: OWNER.password, roles: [{ role: 'readWrite', db: 'app' }] });
				await admin.db('admin').command({ createUser: READER.user, pwd: READER.password, roles: [{ role: 'read', db: 'app' }] });
				const app = admin.db('app');
				await app.collection(COLLECTION).insertMany(fixtureDocs());
				await app.createCollection(VIEW, { viewOn: COLLECTION, pipeline: [{ $project: { name: 1 } }] });
				// Mixed `_id` types, for keyset paging across BSON type brackets.
				await app.collection('mixed_ids').insertMany([
					{ _id: 3 as never, v: 1 },
					{ _id: BSON.Long.fromString('9007199254740993') as never, v: 2 },
					{ _id: 'b' as never, v: 3 },
					{ _id: 'a' as never, v: 4 },
					{ _id: new BSON.ObjectId() as never, v: 5 },
					{ _id: new Date(0) as never, v: 6 },
					{ _id: 1.5 as never, v: 7 },
				]);
			}),
		);
	}, 300_000);

	afterAll(async () => {
		for (const client of admins.values()) await client.close().catch(() => undefined);
		await runtime?.cleanup();
		if (tempDir) await rm(tempDir, { recursive: true, force: true });
	}, 120_000);

	const fixture = (instance: Instance) => ({
		object: { path: [COLLECTION], kind: 'collection' as const },
		rowCount: ROW_COUNT,
		keyColumns: ['_id'],
		editableColumn: 'name',
		selectAllInput: `{"find":"${COLLECTION}","filter":{}}`,
		slowInput: `{"find":"${COLLECTION}","filter":{"$where":"sleep(100) || true"}}`,
		writeInput: `{"delete":"${COLLECTION}","deletes":[{"q":{},"limit":0}]}`,
		readOnlyEscapes: [
			`{"aggregate":"${COLLECTION}","pipeline":[{"$out":"x"}],"cursor":{}}`,
			`{"aggregate":"${COLLECTION}","pipeline":[{"$facet":{"a":[{"$merge":{"into":"x"}}]}}],"cursor":{}}`,
			`{"drop":"${COLLECTION}"}`,
			`{"insert":"${COLLECTION}","documents":[{"a":1}]}`,
			`{"update":"${COLLECTION}","updates":[{"q":{},"u":{"$set":{"name":"x"}},"multi":true}]}`,
			'{"dropDatabase":1}',
			'{"eval":"1"}',
		],
		reset: () => reset(instance),
		scratchCreate: { op: 'create-collection' as const, parent: [], name: 'conformance_scratch' },
	});

	for (const instance of instances) {
		// Interim: activations carry the owner credential, read-only rests on the session flag.
		describeConformance({
			name: `mongodb ${instance.version} (owner credential)`,
			plugin: mongodbPlugin,
			target: target(instance, OWNER),
			fixture: fixture(instance),
		});
		// Phase 3: read-only sessions connect as a `read`-role principal.
		describeConformance({
			name: `mongodb ${instance.version} (read-role credential)`,
			plugin: mongodbPlugin,
			target: target(instance, OWNER),
			readOnlyTarget: target(instance, READER),
			fixture: fixture(instance),
		});
	}
}
