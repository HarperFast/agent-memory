import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { __test, databases, models } from 'harper';
import { resolvePrincipal, setPrincipalResolver } from '../dist/index.js';
import { importMemories } from '../dist/import.js';
import { confirmMemory, getMemory, linkSupersedes, putMemory, withdrawMemory } from '../dist/lifecycle.js';
import { MemoryMcpResource } from '../dist/resource.js';
import { createPrincipal, curates } from '../dist/scopes.js';
import { applySettings, parseSettings } from '../dist/settings.js';
import { memoryCandidates } from '../dist/supersession.js';

const grant = (id, read, write, curate) => createPrincipal({ id, grants: { read, write, curate } });
const alice = grant('alice', ['global', 'team:x'], ['global', 'team:x']);
const bob = grant('bob', ['global'], ['global']);
const dave = grant('dave', ['global', 'customer:*'], ['global', 'customer:*']);
const curator = grant('cur', ['global'], ['global'], ['global']);
const clearedCurator = grant('cleared-cur', ['global', 'customer:*'], ['global', 'customer:*'], ['global']);
const root = createPrincipal({ id: 'root', superUser: true });
const context = { user: { username: 'request-user' } };
const ifMatch = (value) => ({ ...context, headers: { 'if-match': typeof value === 'number' ? `"${value}"` : value } });
const idFor = (tag) => `mem-${tag}--`.padEnd(16, '_');
const stored = (id) => __test.stores.get('Memory').get(id);
const lockedIds = () => __test.lockLog.filter((entry) => entry.table === 'Memory').map((entry) => entry.id);

const create = async (tag, scopes, principal = alice, overrides = {}) =>
	(
		await putMemory(
			idFor(tag),
			{ title: `About ${tag}`, content: `The ${tag} service restarts nightly.`, scopes, ...overrides },
			principal,
			context,
		)
	).memory;

async function rejection(promise, statusCode, code) {
	const error = await promise.then(
		() => null,
		(reason) => reason,
	);
	assert.ok(error, 'expected the call to reject');
	assert.equal(error.statusCode, statusCode, error.message);
	if (code) assert.equal(error.code, code);
	return error;
}

beforeEach(() => {
	__test.reset();
	applySettings(parseSettings({}));
	setPrincipalResolver(undefined);
});

describe('the curate grant', () => {
	it('covers a memory only when it can read it and every label matches, never a user: label', () => {
		const owned = (scopes, extra = {}) => ({ ownerId: 'someone', status: 'active', scopes, ...extra });
		assert.equal(curates(owned(['global']), curator), true);
		assert.equal(curates(owned(['global', 'team:x']), curator), false);
		assert.equal(curates(owned(['global', 'user:cur']), curator), false, 'no implicit user:<self>');
		assert.equal(curates(owned(['user:cur']), curator), false);
		assert.equal(curates(owned([]), curator), false);
		assert.equal(curates(owned(['global'], { status: 'withdrawn' }), curator), false, 'unreadable once withdrawn');
		assert.equal(curates(owned(['global'], { contentFlag: { kind: 'x' } }), curator), false, 'quarantined');
		assert.equal(curates(owned(['global'], { contentFlag: { kind: 'x' } }), clearedCurator), true);
		assert.equal(curates(owned(['global']), bob), false, 'no curate grant');
		const reads = grant('reads-team', ['team:x'], [], ['global']);
		assert.equal(curates(owned(['global']), reads), false, 'curate without read covers nothing');
	});

	it('ignores user: patterns and a curate value that is not a list', () => {
		const rejected = [];
		const wide = createPrincipal(
			{ id: 'wide', grants: { read: ['global'], curate: ['user:*', 'user:alice', 'team:*'] } },
			(value) => rejected.push(value),
		);
		assert.deepEqual(rejected, ['user:*', 'user:alice']);
		assert.equal(curates({ ownerId: 'alice', scopes: ['user:alice'] }, wide), false);
		const odd = [];
		const scalar = createPrincipal({ id: 'odd', grants: { read: ['global'], curate: 'global' } }, (value) =>
			odd.push(value),
		);
		assert.deepEqual(odd, ['global']);
		assert.equal(curates({ ownerId: 'alice', scopes: ['global'] }, scalar), false);
	});

	it('merges role and user curate rows, and a delegate does not inherit its principal’s', async () => {
		const member = (username, role) => ({ user: { username, role: { role, permission: {} } } });
		await databases.memory.ScopeGrant.put({ id: 'role:curator', read: ['global'], curate: ['global'] });
		await databases.memory.ScopeGrant.put({ id: 'user:cur', curate: ['team:x'] });
		const resolved = await resolvePrincipal(member('cur', 'curator'));
		assert.equal(curates({ ownerId: 'a', scopes: ['global'] }, resolved), true);
		assert.equal(curates({ ownerId: 'a', scopes: ['global', 'team:x'] }, resolved), true);
		assert.equal(Object.hasOwn(resolved, 'curate'), false, 'the public principal shape is unchanged');
		await databases.memory.ScopeGrant.put({ id: 'user:cur-agent', read: ['global'], actsFor: 'cur' });
		const delegate = await resolvePrincipal(member('cur-agent', 'agents'));
		assert.equal(curates({ ownerId: 'a', scopes: ['global'] }, delegate), false);
		await databases.memory.ScopeGrant.put({ id: 'role:curator', read: ['global'] });
		await databases.memory.ScopeGrant.put({ id: 'user:cur' });
		const revoked = await resolvePrincipal(member('cur', 'curator'));
		assert.equal(curates({ ownerId: 'a', scopes: ['global'] }, revoked), false, 'revoked on the next request');
		await databases.memory.ScopeGrant.put({ id: 'role:curator', read: ['global'], curate: 'global' });
		await databases.memory.ScopeGrant.put({ id: 'user:cur', read: ['team:x'], curate: ['team:x'] });
		const scalar = await resolvePrincipal(member('cur', 'curator'));
		assert.equal(curates({ ownerId: 'a', scopes: ['global'] }, scalar), false, 'a stored non-list grants nothing');
		assert.equal(curates({ ownerId: 'a', scopes: ['team:x'] }, scalar), true, 'the user row still grants');
	});
});

describe('withdraw by a curator', () => {
	it('withdraws a memory it does not own, recording itself and its reason', async () => {
		const memory = await create('orphan', ['global'], bob);
		const view = await withdrawMemory(memory.id, { reason: 'contradicts current policy' }, curator, ifMatch(1));
		assert.equal(view.status, 'withdrawn');
		const row = stored(memory.id);
		assert.equal(row.status, 'withdrawn');
		assert.equal(row.withdrawnBy, 'cur');
		assert.equal(row.withdrawnReason, 'contradicts current policy');
		assert.equal(row.ownerId, 'bob');
	});

	it('needs a reason and one concrete revision, and a refused request locks nothing else', async () => {
		const target = await create('target', ['global'], bob);
		const citer = await create('citer', ['global'], bob, { evidence: [{ kind: 'memory', ref: target.id }] });
		__test.lockLog.length = 0;
		await rejection(withdrawMemory(target.id, {}, curator, ifMatch(1)), 400, 'reason_required');
		await rejection(withdrawMemory(target.id, { reason: 'stale' }, curator, ifMatch('*')), 428, 'if_match_required');
		await rejection(withdrawMemory(target.id, { reason: 'stale' }, curator, ifMatch('"1", "2"')), 428);
		await rejection(withdrawMemory(target.id, { reason: 'stale' }, curator, context), 428, 'if_match_required');
		await rejection(withdrawMemory(target.id, { reason: 'stale' }, curator, ifMatch(9)), 412, 'precondition_failed');
		assert.ok(!lockedIds().includes(citer.id), 'no refused request planned the citer fan-out');
		assert.equal(stored(target.id).status, 'active');
		await withdrawMemory(target.id, {}, bob, ifMatch('*'));
		assert.equal(stored(target.id).status, 'withdrawn');
	});

	it('is refused 403 on a readable memory with any label outside its patterns', async () => {
		const team = await create('team', ['global', 'team:x']);
		const customer = await create('customer', ['global', 'customer:acme'], dave);
		const personal = await create('personal', ['global', 'user:alice']);
		for (const memory of [team, customer, personal]) {
			await rejection(withdrawMemory(memory.id, { reason: 'r' }, curator, ifMatch(1)), 403, 'not_memory_owner');
			assert.equal(stored(memory.id).status, 'active');
		}
	});

	it('gets the missing-id 404 for memories it cannot read', async () => {
		const missing = await rejection(withdrawMemory(idFor('nothing'), { reason: 'r' }, curator, ifMatch(1)), 404);
		const customerOnly = await create('cust-only', ['customer:acme'], dave);
		const privateOnly = await create('private-only', ['user:alice']);
		const flagged = await create('flagged', ['global'], bob);
		__test.stores.get('Memory').get(flagged.id).contentFlag = { kind: 'possible-customer-detail', source: 'pattern' };
		__test.stores.get('Memory').get(flagged.id).contentFlagged = true;
		for (const memory of [customerOnly, privateOnly, flagged]) {
			const error = await rejection(withdrawMemory(memory.id, {}, curator, ifMatch(1)), 404);
			assert.deepEqual([error.code, error.message], [missing.code, missing.message]);
		}
	});

	it('restores what a mistaken replacement superseded', async () => {
		const original = await create('original', ['global'], bob);
		const replacement = (
			await putMemory(
				idFor('replacement'),
				{ title: 'Wrong', content: 'A wrong correction.', scopes: ['global'], supersedes: [original.id] },
				alice,
				context,
			)
		).memory;
		assert.equal(stored(original.id).status, 'superseded');
		await withdrawMemory(replacement.id, { reason: 'wrong correction' }, curator, ifMatch(1));
		assert.equal(stored(original.id).status, 'active');
		assert.equal(stored(original.id).lastEventKind, 'restored');
	});

	it('is refused, changing nothing, when it would restore an imported predecessor outside its patterns', async () => {
		const row = (tag, scopes, extra = {}) => ({
			id: idFor(tag),
			ownerId: 'former-staff',
			title: tag,
			content: `${tag} content`,
			scopes,
			status: 'active',
			...extra,
		});
		await importMemories(
			{
				rows: [
					row('imp-new', ['global'], { supersedes: [idFor('imp-team')] }),
					row('imp-team', ['global', 'team:x']),
					row('imp-cust', ['customer:acme']),
					row('imp-hides', ['global'], { supersedes: [idFor('imp-cust')] }),
				],
			},
			root,
			context,
		);
		assert.equal(stored(idFor('imp-team')).status, 'superseded');
		for (const tag of ['imp-new', 'imp-hides']) {
			const error = await rejection(
				withdrawMemory(idFor(tag), { reason: 'duplicate' }, curator, ifMatch(1)),
				403,
				'curate_scope_exceeded',
			);
			assert.ok(!error.message.includes(idFor('imp-team')) && !error.message.includes(idFor('imp-cust')));
			assert.equal(stored(idFor(tag)).status, 'active');
		}
		assert.equal(stored(idFor('imp-team')).status, 'superseded');
		assert.equal(stored(idFor('imp-cust')).status, 'superseded');
		await withdrawMemory(idFor('imp-new'), {}, root, ifMatch(1));
		assert.equal(stored(idFor('imp-team')).status, 'active');
	});

	it('withdraws when an uncurated predecessor stays superseded by another memory', async () => {
		const row = (tag, scopes, createdAt, extra = {}) => ({
			id: idFor(tag),
			ownerId: 'former-staff',
			title: tag,
			content: `${tag} content`,
			scopes,
			status: 'active',
			createdAt,
			...extra,
		});
		await importMemories(
			{
				rows: [
					row('older', ['global'], '2026-01-01T00:00:00.000Z', { supersedes: [idFor('base')] }),
					row('newer', ['global', 'team:x'], '2026-02-01T00:00:00.000Z', { supersedes: [idFor('base')] }),
					row('base', ['global', 'team:x'], '2025-12-01T00:00:00.000Z'),
				],
			},
			root,
			context,
		);
		assert.equal(stored(idFor('base')).supersededBy, idFor('newer'));
		await withdrawMemory(idFor('older'), { reason: 'duplicate' }, curator, ifMatch(1));
		assert.equal(stored(idFor('older')).status, 'withdrawn');
		assert.equal(stored(idFor('base')).supersededBy, idFor('newer'));
	});

	it('is refused a withdrawal that would re-point an uncurated predecessor', async () => {
		const row = (tag, scopes, createdAt, extra = {}) => ({
			id: idFor(tag),
			ownerId: 'former-staff',
			title: tag,
			content: `${tag} content`,
			scopes,
			status: 'active',
			createdAt,
			...extra,
		});
		await importMemories(
			{
				rows: [
					row('rp-older', ['global', 'team:x'], '2026-01-01T00:00:00.000Z', { supersedes: [idFor('rp-base')] }),
					row('rp-newer', ['global'], '2026-02-01T00:00:00.000Z', { supersedes: [idFor('rp-base')] }),
					row('rp-base', ['global', 'team:x'], '2025-12-01T00:00:00.000Z'),
				],
			},
			root,
			context,
		);
		assert.equal(stored(idFor('rp-base')).supersededBy, idFor('rp-newer'));
		await rejection(
			withdrawMemory(idFor('rp-newer'), { reason: 'duplicate' }, curator, ifMatch(1)),
			403,
			'curate_scope_exceeded',
		);
		assert.equal(stored(idFor('rp-newer')).status, 'active');
		assert.equal(stored(idFor('rp-base')).supersededBy, idFor('rp-newer'));
	});

	it('flags citers outside its labels without revealing them', async () => {
		const source = await create('source', ['global'], bob);
		const citer = await create('cust-citer', ['customer:acme'], dave, {
			evidence: [{ kind: 'memory', ref: source.id }],
		});
		const view = await withdrawMemory(source.id, { reason: 'obsolete' }, curator, ifMatch(1));
		assert.equal(stored(citer.id).needsReview.cause, 'withdrawn');
		assert.ok(!JSON.stringify(view).includes(citer.id));
	});

	it('uses the row under the lock, not the planning read', async () => {
		const memory = await create('raced', ['global'], bob);
		const Memory = databases.memory.Memory;
		const get = Memory.get;
		let planningReads = 0;
		Memory.get = async function (id, ctx) {
			const row = await get.call(this, id, ctx);
			if (id === memory.id && !ctx?.transaction && planningReads++ === 0) {
				__test.stores.get('Memory').get(id).scopes = ['global', 'team:x'];
			}
			return row;
		};
		try {
			await rejection(withdrawMemory(memory.id, { reason: 'r' }, curator, ifMatch(1)), 403, 'not_memory_owner');
		} finally {
			Memory.get = get;
		}
		assert.equal(stored(memory.id).status, 'active');
	});

	it('leaves non-curators exactly as before', async () => {
		const memory = await create('plain', ['global'], alice);
		await rejection(withdrawMemory(memory.id, { reason: 'r' }, bob, ifMatch(1)), 403, 'not_memory_owner');
		await rejection(putMemory(memory.id, { content: 'edited' }, curator, ifMatch(1)), 403, 'not_memory_owner');
	});
});

describe('confirm by a curator', () => {
	const flaggedPair = async () => {
		const source = await create('cited', ['global'], bob);
		const citer = await create('citing', ['global'], bob, { evidence: [{ kind: 'memory', ref: source.id }] });
		await withdrawMemory(source.id, {}, bob, ifMatch(1));
		assert.ok(stored(citer.id).needsReview);
		return citer;
	};

	it('clears a review flag it can see at the revision it names, recording itself', async () => {
		const citer = await flaggedPair();
		const revision = stored(citer.id).revision;
		const view = await confirmMemory(citer.id, {}, curator, ifMatch(revision));
		assert.equal(view.needsReview, null);
		assert.equal(stored(citer.id).needsReview, null);
		assert.equal(stored(citer.id).confirmed.by, 'cur');
	});

	it('needs one concrete revision', async () => {
		const citer = await flaggedPair();
		await rejection(confirmMemory(citer.id, {}, curator, context), 428, 'if_match_required');
		await rejection(confirmMemory(citer.id, {}, curator, ifMatch('*')), 428, 'if_match_required');
		assert.ok(stored(citer.id).needsReview);
	});

	it('leaves a flag whose source it cannot read, while recording the confirmation', async () => {
		const source = await create('cust-source', ['customer:acme'], dave);
		const citer = await create('global-citer', ['global'], dave, { evidence: [{ kind: 'memory', ref: source.id }] });
		await withdrawMemory(source.id, {}, dave, ifMatch(1));
		const revision = stored(citer.id).revision;
		const view = await confirmMemory(citer.id, {}, curator, ifMatch(revision));
		assert.equal(view.needsReview, null, 'the curator still sees no flag');
		assert.equal(stored(citer.id).needsReview.sourceId, source.id);
		assert.equal(stored(citer.id).confirmed.by, 'cur');
		assert.ok((await getMemory(citer.id, dave, context)).needsReview, 'a reader of the source still sees it');
	});

	it('is refused outside its patterns and on what it cannot read', async () => {
		const team = await create('confirm-team', ['global', 'team:x']);
		await rejection(confirmMemory(team.id, {}, curator, ifMatch(1)), 403, 'not_memory_owner');
		const privateOnly = await create('confirm-private', ['user:alice']);
		await rejection(confirmMemory(privateOnly.id, {}, curator, ifMatch(1)), 404);
	});
});

describe('link and candidates by a curator', () => {
	const DUPLICATE = 'The nightly compaction job holds the write lock for about ninety seconds.';
	const duplicatePair = async () => {
		const older = (
			await putMemory(idFor('dup-1-old'), { title: 'Compaction', content: DUPLICATE, scopes: ['global'] }, bob, context)
		).memory;
		await new Promise((resolve) => setTimeout(resolve, 2));
		const newer = (
			await putMemory(
				idFor('dup-2-new'),
				{ title: 'Compaction lock', content: DUPLICATE, scopes: ['global'] },
				alice,
				context,
			)
		).memory;
		return { older, newer };
	};

	it('collapses a duplicate into an existing memory it does not own, at the revisions it judged', async () => {
		const { older, newer } = await duplicatePair();
		const view = await linkSupersedes(newer.id, { ids: [older.id], revisions: { [older.id]: 1 } }, curator, ifMatch(1));
		assert.deepEqual(view.supersedes, [older.id]);
		assert.equal(stored(older.id).status, 'superseded');
		assert.equal(stored(older.id).supersededBy, newer.id);
		assert.equal(stored(newer.id).ownerId, 'alice');
	});

	it('needs revisions and one concrete If-Match, and is refused outside its patterns', async () => {
		const { older, newer } = await duplicatePair();
		__test.lockLog.length = 0;
		await rejection(linkSupersedes(newer.id, { ids: [older.id] }, curator, ifMatch(1)), 428, 'revisions_required');
		await rejection(
			linkSupersedes(newer.id, { ids: [older.id], revisions: { [older.id]: 1 } }, curator, ifMatch('*')),
			428,
			'if_match_required',
		);
		await rejection(
			linkSupersedes(newer.id, { ids: [older.id], revisions: { [older.id]: 2 } }, curator, ifMatch(1)),
			412,
			'precondition_failed',
		);
		assert.ok(!lockedIds().includes(older.id), 'a refused link locks only the replacement');
		assert.equal(stored(older.id).status, 'active');
		const team = await create('link-team', ['global', 'team:x']);
		await rejection(
			linkSupersedes(team.id, { ids: [older.id], revisions: { [older.id]: 1 } }, curator, ifMatch(1)),
			403,
			'not_memory_owner',
		);
		await linkSupersedes(newer.id, { ids: [older.id] }, alice, ifMatch('*'));
		assert.equal(stored(older.id).status, 'superseded');
	});

	it('lists candidates for a memory it curates, and not for one outside its patterns', async () => {
		const { older, newer } = await duplicatePair();
		const candidates = await memoryCandidates(newer.id, curator, context);
		assert.deepEqual(
			candidates.map((candidate) => candidate.id),
			[older.id],
		);
		const team = await create('cand-team', ['global', 'team:x'], alice, { content: DUPLICATE });
		await rejection(memoryCandidates(team.id, curator, context), 403, 'not_memory_owner');
		const privateOnly = await create('cand-private', ['user:alice'], alice, { content: DUPLICATE });
		await rejection(memoryCandidates(privateOnly.id, curator, context), 404);
	});
});

describe('MCP: candidatesNote and supersede', () => {
	const user = (username) => ({ user: { username } });
	const COMPACTION = 'The nightly compaction job holds the write lock for about ninety seconds.';

	beforeEach(async () => {
		applySettings(parseSettings({ mcp: true }));
		await databases.memory.ScopeGrant.put({ id: 'user:alice', read: ['global'], write: ['global'] });
		await databases.memory.ScopeGrant.put({ id: 'user:cur', read: ['global'], write: ['global'], curate: ['global'] });
	});

	it('adds the note only when a returned candidate was not applied', async () => {
		const resource = new MemoryMcpResource();
		const first = await resource.mcpRemember(
			{ title: 'Compaction', content: COMPACTION, scopes: ['global'] },
			user('alice'),
		);
		assert.deepEqual(first.candidates, []);
		assert.equal(first.candidatesNote, undefined);
		const second = await resource.mcpRemember(
			{ title: 'Compaction again', content: COMPACTION, scopes: ['global'] },
			user('alice'),
		);
		assert.deepEqual(
			second.candidates.map((candidate) => candidate.id),
			[first.id],
		);
		assert.match(second.candidatesNote, /call supersede with this id/);
		assert.match(second.candidatesNote, /same scopes/);
		assert.doesNotMatch(second.candidatesNote, /withdraw/);
		const revised = await resource.mcpRevise({ id: second.id, revision: 1, tags: ['ops'] }, user('alice'));
		assert.equal(revised.candidatesNote, second.candidatesNote);
	});

	it('omits the note on an identical retry of a memory that has since been superseded', async () => {
		const resource = new MemoryMcpResource();
		const write = { id: idFor('retried'), title: 'Compaction', content: COMPACTION, scopes: ['global'] };
		await resource.mcpRemember(write, user('alice'));
		const replacement = await resource.mcpRemember(
			{ title: 'Compaction', content: COMPACTION, scopes: ['global'], supersedes: [write.id] },
			user('alice'),
		);
		const retry = await resource.mcpRemember(write, user('alice'));
		assert.equal(retry.status, 'superseded');
		assert.equal(retry.created, false);
		assert.equal(retry.candidatesNote, undefined, JSON.stringify(retry));
		assert.ok(replacement.id);
	});

	it('omits the note when every candidate was applied by the judge', async () => {
		applySettings(parseSettings({ mcp: true, supersession: { mode: 'auto', judge: 'local:judge' } }));
		models.generator = () => 'supersedes';
		const resource = new MemoryMcpResource();
		const first = await resource.mcpRemember(
			{ title: 'Compaction', content: COMPACTION, scopes: ['global'] },
			user('alice'),
		);
		const second = await resource.mcpRemember(
			{ title: 'Compaction now', content: COMPACTION, scopes: ['global'] },
			user('alice'),
		);
		assert.deepEqual(
			second.candidates.map((candidate) => [candidate.id, candidate.applied]),
			[[first.id, true]],
		);
		assert.equal(second.candidatesNote, undefined);
	});

	it('omits the note when the judge says every candidate stays', async () => {
		applySettings(parseSettings({ mcp: true, supersession: { mode: 'suggest', judge: 'local:judge' } }));
		const resource = new MemoryMcpResource();
		const first = await resource.mcpRemember(
			{ title: 'Compaction', content: COMPACTION, scopes: ['global'] },
			user('alice'),
		);
		for (const verdict of ['refines', 'unrelated']) {
			models.generator = () => verdict;
			const next = await resource.mcpRemember(
				{ title: `Compaction ${verdict}`, content: COMPACTION, scopes: ['global'] },
				user('alice'),
			);
			assert.ok(next.candidates.some((candidate) => candidate.id === first.id && candidate.verdict === verdict));
			assert.ok(next.candidates.every((candidate) => candidate.verdict === verdict));
			assert.equal(next.candidatesNote, undefined, verdict);
		}
		models.generator = () => 'supersedes';
		const judged = await resource.mcpRemember(
			{ title: 'Compaction replaced', content: COMPACTION, scopes: ['global'] },
			user('alice'),
		);
		assert.match(judged.candidatesNote, /supersede/, 'suggest mode never applies, so a supersedes verdict asks');
	});

	it('links through supersede under the REST rules: the owner, and a curator with revisions', async () => {
		const resource = new MemoryMcpResource();
		const older = await resource.mcpRemember({ title: 'Old', content: COMPACTION, scopes: ['global'] }, user('alice'));
		const newer = await resource.mcpRemember(
			{ title: 'New', content: `${COMPACTION} Measured again.`, scopes: ['global'] },
			user('alice'),
		);
		const { memory } = await resource.mcpSupersede({ id: newer.id, revision: 1, ids: [older.id] }, user('alice'));
		assert.deepEqual(memory.supersedes, [older.id]);
		assert.equal(stored(older.id).status, 'superseded');

		const third = await resource.mcpRemember(
			{ title: 'Third', content: 'Separate fact.', scopes: ['global'] },
			user('alice'),
		);
		const fourth = await resource.mcpRemember(
			{ title: 'Fourth', content: 'Separate fact, again.', scopes: ['global'] },
			user('alice'),
		);
		await assert.rejects(
			resource.mcpSupersede({ id: fourth.id, revision: 1, ids: [third.id] }, user('cur')),
			(error) => error.statusCode === 428 && error.code === 'revisions_required',
		);
		await resource.mcpSupersede(
			{ id: fourth.id, revision: 1, ids: [third.id], revisions: { [third.id]: 1 } },
			user('cur'),
		);
		assert.equal(stored(third.id).supersededBy, fourth.id);
		await assert.rejects(
			resource.mcpSupersede({ id: fourth.id, ids: [third.id] }, user('alice')),
			(error) => error.statusCode === 428,
		);
		await assert.rejects(
			resource.mcpSupersede({ id: fourth.id, revision: 2, ids: [third.id], extra: 1 }, user('alice')),
			(error) => error.statusCode === 400,
		);
	});

	it('withdraws for a curator only with a reason', async () => {
		const resource = new MemoryMcpResource();
		const memory = await resource.mcpRemember(
			{ title: 'Stale', content: 'Stale policy.', scopes: ['global'] },
			user('alice'),
		);
		await assert.rejects(
			resource.mcpWithdraw({ id: memory.id, revision: 1 }, user('cur')),
			(error) => error.statusCode === 400 && error.code === 'reason_required',
		);
		const { memory: withdrawn } = await resource.mcpWithdraw(
			{ id: memory.id, revision: 1, reason: 'superseded by policy' },
			user('cur'),
		);
		assert.equal(withdrawn.status, 'withdrawn');
		assert.equal(stored(memory.id).withdrawnBy, 'cur');
	});
});
