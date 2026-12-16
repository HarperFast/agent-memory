// Needs `npm run install:fixtures` first: the fixture app loads the packed plugin from its own node_modules.
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const require = createRequire(import.meta.url);
const fixturePath = join(import.meta.dirname, 'fixtures', 'memory-app');
const PASSWORD = 'Curate-test-1!';
const CURATOR_GRANT = { id: 'role:curator', read: ['global'], write: ['global'], curate: ['global'] };

suite('@harperfast/agent-memory curate grant over HTTP and MCP', (ctx: ContextWithHarper) => {
	const basic = (username: string, password: string) =>
		'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');

	async function operation(body: object) {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: basic(ctx.harper.admin.username, ctx.harper.admin.password),
			},
			body: JSON.stringify(body),
		});
		const text = await response.text();
		ok(response.ok, `${JSON.stringify(body)} → ${response.status} ${text}`);
		return JSON.parse(text);
	}

	async function call(user: string, method: string, path: string, body?: unknown, ifMatch?: number | string) {
		const response = await fetch(`${ctx.harper.httpURL}/Memory/${path}`, {
			method,
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				Authorization: basic(user, PASSWORD),
				...(ifMatch !== undefined && { 'If-Match': typeof ifMatch === 'number' ? `"${ifMatch}"` : ifMatch }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await response.text();
		let parsed: any;
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = text;
		}
		return { status: response.status, body: parsed, text };
	}

	async function mcp(user: string, method: string, params: object, sessionId?: string) {
		const response = await fetch(`${ctx.harper.httpURL}/mcp`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				Authorization: basic(user, PASSWORD),
				...(sessionId && { 'Mcp-Session-Id': sessionId, 'MCP-Protocol-Version': '2025-06-18' }),
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
		});
		return {
			status: response.status,
			sessionId: response.headers.get('mcp-session-id') ?? undefined,
			body: await response.json(),
		};
	}

	async function session(user: string) {
		const init = await mcp(user, 'initialize', {
			protocolVersion: '2025-06-18',
			capabilities: {},
			clientInfo: { name: 'curate-integration-test', version: '1.0.0' },
		});
		strictEqual(init.status, 200, JSON.stringify(init.body));
		return init.sessionId!;
	}

	async function tool(user: string, sessionId: string, name: string, args: object) {
		const response = await mcp(user, 'tools/call', { name, arguments: args }, sessionId);
		strictEqual(response.status, 200, JSON.stringify(response.body));
		const result = response.body.result;
		return { isError: Boolean(result?.isError), value: result?.content?.[0]?.text, raw: response.body };
	}

	const memId = (tag: string) => `mem-cur-${tag}`.padEnd(16, '_');
	const create = async (user: string, tag: string, scopes: string[], extra: object = {}) => {
		const created = await call(user, 'PUT', memId(tag), {
			title: `About ${tag}`,
			content: `The ${tag} service restarts nightly.`,
			scopes,
			...extra,
		});
		strictEqual(created.status, 201, JSON.stringify(created.body));
		return memId(tag);
	};
	const setCuratorGrant = (record: object) =>
		operation({ operation: 'upsert', database: 'memory', table: 'ScopeGrant', records: [record] });

	before(async () => {
		await setupHarperWithFixture(ctx, fixturePath, {
			harperBinPath:
				process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT ??
				join(dirname(require.resolve('harper')), 'bin', 'harper.js'),
			config: {
				threads: { count: 1 },
				logging: { stdStreams: true },
				authentication: { authorizeLocal: false },
				mcp: { application: { mountPath: '/mcp' } },
			},
		});
		await operation({ operation: 'add_role', role: 'member', permission: { super_user: false } });
		await operation({ operation: 'add_role', role: 'curator', permission: { super_user: false } });
		for (const username of ['alice', 'bob', 'dave']) {
			await operation({ operation: 'add_user', username, password: PASSWORD, role: 'member', active: true });
		}
		await operation({ operation: 'add_user', username: 'cur', password: PASSWORD, role: 'curator', active: true });
		await operation({
			operation: 'upsert',
			database: 'memory',
			table: 'ScopeGrant',
			records: [
				{ id: 'role:member', read: ['global'], write: ['global'] },
				{ id: 'user:dave', read: ['customer:*'], write: ['customer:*'] },
				CURATOR_GRANT,
			],
		});
		const deadline = Date.now() + 60_000;
		let ready = await call('alice', 'GET', '?q=warmup');
		while (ready.status === 503 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			ready = await call('alice', 'GET', '?q=warmup');
		}
		strictEqual(ready.status, 200, JSON.stringify(ready.body));
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('a curator withdraws a global memory it does not own, with a reason and the exact revision', async () => {
		const id = await create('bob', 'withdraw', ['global']);
		strictEqual((await call('cur', 'DELETE', id, undefined, 1)).body.code, 'reason_required');
		strictEqual((await call('cur', 'DELETE', `${id}?reason=stale`, undefined, '*')).status, 428);
		strictEqual((await call('cur', 'DELETE', `${id}?reason=stale`)).status, 428);
		const withdrawn = await call('cur', 'DELETE', `${id}?reason=contradicts%20policy`, undefined, 1);
		strictEqual(withdrawn.status, 200, JSON.stringify(withdrawn.body));
		const tombstone = (await call('bob', 'GET', id)).body.memory;
		strictEqual(tombstone.status, 'withdrawn');
		strictEqual(tombstone.withdrawnBy, 'cur');
		strictEqual(tombstone.withdrawnReason, 'contradicts policy');
		strictEqual(tombstone.ownerId, 'bob');
	});

	test('a curator gets 403 on a mixed-label memory and the missing-id 404 on what it cannot read', async () => {
		const mixed = await create('dave', 'mixed', ['global', 'customer:x']);
		const mixedTry = await call('cur', 'DELETE', `${mixed}?reason=r`, undefined, 1);
		strictEqual(mixedTry.status, 403);
		strictEqual(mixedTry.body.code, 'not_memory_owner');
		const hidden = await create('dave', 'hidden', ['customer:x']);
		const unreadable = await call('cur', 'DELETE', `${hidden}?reason=r`, undefined, 1);
		const missing = await call('cur', 'DELETE', `${memId('never')}?reason=r`, undefined, 1);
		strictEqual(unreadable.status, 404);
		strictEqual(unreadable.text, missing.text);
		strictEqual((await call('cur', 'PUT', mixed, { content: 'edited' }, 1)).status, 403);
		const own = await create('alice', 'revise', ['global']);
		const revise = await call('cur', 'PUT', own, { content: 'edited' }, 1);
		strictEqual(revise.status, 403);
		strictEqual(revise.body.code, 'not_memory_owner');
	});

	test('a curator confirms a flagged memory, lists candidates and links a duplicate, at the revisions it judged', async () => {
		const source = await create('bob', 'source', ['global']);
		const citer = await create('bob', 'citer', ['global'], { evidence: [{ kind: 'memory', ref: source }] });
		strictEqual((await call('bob', 'DELETE', source, undefined, 1)).status, 200);
		const flagged = (await call('cur', 'GET', citer)).body.memory;
		ok(flagged.needsReview, JSON.stringify(flagged));
		strictEqual((await call('cur', 'POST', `${citer}/confirm`, {})).status, 428);
		const confirmed = await call('cur', 'POST', `${citer}/confirm`, {}, flagged.revision);
		strictEqual(confirmed.status, 200, JSON.stringify(confirmed.body));
		strictEqual(confirmed.body.memory.needsReview, null);
		strictEqual(confirmed.body.memory.confirmed.by, 'cur');

		const text = 'The nightly compaction job holds the write lock for about ninety seconds.';
		const older = memId('dup-1-old');
		const newer = memId('dup-2-new');
		strictEqual(
			(await call('bob', 'PUT', older, { title: 'Compaction', content: text, scopes: ['global'] })).status,
			201,
		);
		strictEqual(
			(await call('alice', 'PUT', newer, { title: 'Compaction', content: text, scopes: ['global'] })).status,
			201,
		);
		const candidates = await call('cur', 'GET', `${newer}/candidates`);
		strictEqual(candidates.status, 200, JSON.stringify(candidates.body));
		ok(
			candidates.body.candidates.some((candidate: any) => candidate.id === older),
			JSON.stringify(candidates.body),
		);
		strictEqual(
			(await call('cur', 'POST', `${newer}/supersedes`, { ids: [older] }, 1)).body.code,
			'revisions_required',
		);
		const linked = await call('cur', 'POST', `${newer}/supersedes`, { ids: [older], revisions: { [older]: 1 } }, 1);
		strictEqual(linked.status, 200, JSON.stringify(linked.body));
		deepStrictEqual(linked.body.memory.supersedes, [older]);
		strictEqual((await call('bob', 'GET', older)).body.memory.status, 'superseded');
	});

	test('removing curate from the role takes effect on the next request', async () => {
		const id = await create('bob', 'revoked', ['global']);
		await setCuratorGrant({ id: 'role:curator', read: ['global'], write: ['global'], curate: null });
		try {
			const refused = await call('cur', 'DELETE', `${id}?reason=r`, undefined, 1);
			strictEqual(refused.status, 403);
		} finally {
			await setCuratorGrant(CURATOR_GRANT);
		}
		strictEqual((await call('cur', 'DELETE', `${id}?reason=r`, undefined, 1)).status, 200);
	});

	test('MCP: remember returns candidatesNote on a near-duplicate, and supersede collapses it without a third copy', async () => {
		const alice = await session('alice');
		const cur = await session('cur');
		const text = 'Grebe colony counted at forty pairs on the north lake this spring.';
		const first = JSON.parse(
			(await tool('alice', alice, 'remember', { title: 'Grebes', content: text, scopes: ['global'] })).value,
		);
		strictEqual(first.candidatesNote, undefined);
		// Write-time candidates do not wait for the index; a search does.
		strictEqual((await call('alice', 'GET', '?q=grebe')).status, 200);
		const second = JSON.parse(
			(
				await tool('alice', alice, 'remember', {
					title: 'Grebes again',
					content: `${text} REPLACES`,
					scopes: ['global'],
				})
			).value,
		);
		ok(
			second.candidates.some((candidate: any) => candidate.id === first.id),
			JSON.stringify(second),
		);
		ok(
			typeof second.candidatesNote === 'string' && second.candidatesNote.includes('supersede'),
			JSON.stringify(second),
		);

		const missingRevisions = await tool('cur', cur, 'supersede', { id: second.id, revision: 1, ids: [first.id] });
		ok(missingRevisions.isError, JSON.stringify(missingRevisions.raw));
		const linked = await tool('cur', cur, 'supersede', {
			id: second.id,
			revision: 1,
			ids: [first.id],
			revisions: { [first.id]: 1 },
		});
		ok(!linked.isError, JSON.stringify(linked.raw));
		strictEqual((await call('alice', 'GET', first.id)).body.memory.supersededBy, second.id);
		const reasonless = await tool('cur', cur, 'withdraw', { id: second.id, revision: 2 });
		ok(reasonless.isError, JSON.stringify(reasonless.raw));
	});
});
