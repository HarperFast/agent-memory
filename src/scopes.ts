import { badRequest, memoryError } from './errors.ts';

export const GLOBAL_SCOPE = 'global';
const CUSTOMER_NAMESPACE = 'customer';
const SCOPE_LABEL_MAX_CHARS = 128;
// `user:` plus the id must fit a 128-character label.
const PRINCIPAL_ID_MAX_CHARS = 122;
export const MAX_SCOPES_PER_MEMORY = 16;
// Bounds the OR group every search carries.
export const MAX_GRANT_PATTERNS = 256;

const VISIBILITY_PRIVATE = 'private';
const VISIBILITY_SHARED = 'shared';

// `:` would let an id forge a different label (`user:a:b`), `*` would turn it into a wildcard.
const PRINCIPAL_ID_FORBIDDEN = /[\s:*]/;
const LABEL_PATTERN = /^[^\s:*]+:[^\s*]+$/;
const WILDCARD_PATTERN = /^([^\s:*]+):\*$/;

export interface GrantPatterns {
	read?: readonly unknown[];
	write?: readonly unknown[];
	curate?: readonly unknown[];
}

export interface PrincipalInput {
	id: unknown;
	superUser?: boolean;
	source?: string;
	grants?: GrantPatterns;
	actsFor?: unknown;
}

export interface ScopeMatcher {
	readonly exact: ReadonlySet<string>;
	readonly namespaces: ReadonlySet<string>;
}

/**
 * `read` and `write` are the effective grant patterns: `user:<id>` (and `user:<actsFor>`) first, then exact labels,
 * then namespace wildcards (`customer:*`). A pattern that grants nothing (invalid, in the `user` namespace, past
 * MAX_GRANT_PATTERNS, or inside a granted wildcard) is not listed. A super_user's lists do not enumerate its
 * access; `superUser` does. `actsFor` is the principal this one acts for (delegation), or null.
 */
export interface Principal {
	readonly id: string;
	readonly superUser: boolean;
	readonly source: string;
	readonly actsFor: string | null;
	readonly read: readonly string[];
	readonly write: readonly string[];
}

export interface ScopedRecord {
	ownerId?: string;
	scopes?: readonly string[];
	status?: string;
	contentFlag?: unknown;
}

const USER_PREFIX = 'user:';

function userScope(principalId: string): string {
	return `${USER_PREFIX}${principalId}`;
}

export function isScopeLabel(label: unknown): label is string {
	return (
		typeof label === 'string' &&
		label.length <= SCOPE_LABEL_MAX_CHARS &&
		(label === GLOBAL_SCOPE || LABEL_PATTERN.test(label))
	);
}

function isPrincipalId(id: unknown): id is string {
	return (
		typeof id === 'string' && id.length > 0 && id.length <= PRINCIPAL_ID_MAX_CHARS && !PRINCIPAL_ID_FORBIDDEN.test(id)
	);
}

export function requirePrincipalId(id: unknown): string {
	if (typeof id !== 'string' || id.length === 0) {
		throw memoryError('Authenticated principal required', 401, 'principal_required');
	}
	if (id.length > PRINCIPAL_ID_MAX_CHARS) {
		throw badRequest(`Principal id exceeds ${PRINCIPAL_ID_MAX_CHARS} characters`, 'principal_too_long');
	}
	if (PRINCIPAL_ID_FORBIDDEN.test(id)) {
		throw badRequest('Principal id must not contain whitespace, ":" or "*"', 'invalid_principal_id');
	}
	return id;
}

/**
 * Compile grant patterns into a matcher. `user:<self>` is always included, and `user:<actsFor>` for a delegate;
 * neither counts toward MAX_GRANT_PATTERNS. A pattern that is neither an exact label nor `<namespace>:*` is
 * reported in `rejected` and grants nothing; patterns past MAX_GRANT_PATTERNS too. So is any pattern in the
 * `user` namespace: `user:<id>` means the owner and its delegates only, and a grant such as `user:*` would quietly
 * open every private memory. Reading everything is what super_user is for. Without `principalId` (the curate
 * grant) there are no implicit labels, so the matcher covers no `user:` label at all.
 */
export function compileMatcher(
	patterns: readonly unknown[] | undefined,
	principalId?: string,
	actsFor?: string | null,
): { matcher: ScopeMatcher; rejected: unknown[] } {
	const exact = new Set<string>();
	if (principalId !== undefined) exact.add(userScope(principalId));
	if (actsFor) exact.add(userScope(actsFor));
	const implicit = exact.size;
	const namespaces = new Set<string>();
	const rejected: unknown[] = [];
	for (const pattern of patterns ?? []) {
		if (exact.size + namespaces.size >= MAX_GRANT_PATTERNS + implicit) {
			rejected.push(pattern);
			continue;
		}
		const wildcard = typeof pattern === 'string' ? WILDCARD_PATTERN.exec(pattern) : null;
		if (typeof pattern === 'string' && pattern.startsWith(USER_PREFIX)) rejected.push(pattern);
		else if (wildcard) namespaces.add(wildcard[1]);
		else if (isScopeLabel(pattern)) exact.add(pattern);
		else rejected.push(pattern);
	}
	for (const label of exact) {
		if (inWildcard(namespaces, label)) exact.delete(label);
	}
	return { matcher: { exact, namespaces }, rejected };
}

// `global` has no namespace, so no wildcard covers it.
function inWildcard(namespaces: ReadonlySet<string>, label: string): boolean {
	const colon = label.indexOf(':');
	return colon !== -1 && namespaces.has(label.slice(0, colon));
}

function covers(matcher: ScopeMatcher, label: string): boolean {
	return matcher.exact.has(label) || inWildcard(matcher.namespaces, label);
}

// Own, non-enumerable properties: a JSON, spread, prototype-derived or hand-built copy of a principal carries no
// matcher and cannot authorize.
const MATCHER = Symbol('matcher');
const MATCHERS = Symbol('matchers');

interface CompiledList {
	readonly [MATCHER]?: ScopeMatcher;
}

interface PrincipalMatchers {
	readonly read: ScopeMatcher;
	readonly write: ScopeMatcher;
	readonly curate: ScopeMatcher;
}

interface CompiledPrincipal {
	readonly [MATCHERS]?: PrincipalMatchers;
}

const NO_LABELS: ScopeMatcher = Object.freeze({ exact: new Set<string>(), namespaces: new Set<string>() });
const NO_CURATE = Object.freeze({ matcher: NO_LABELS, rejected: Object.freeze([]) as readonly unknown[] });

// Most principals hold no curate grant, so they share NO_CURATE rather than compiling an empty matcher per request.
function compileCurate(patterns: unknown): { matcher: ScopeMatcher; rejected: readonly unknown[] } {
	if (patterns === undefined || patterns === null) return NO_CURATE;
	if (!Array.isArray(patterns)) return { matcher: NO_LABELS, rejected: [patterns] };
	if (patterns.length === 0) return NO_CURATE;
	return compileMatcher(patterns);
}

function patternList(matcher: ScopeMatcher): readonly string[] {
	const patterns = [...matcher.exact, ...[...matcher.namespaces].map((namespace) => `${namespace}:*`)];
	Object.defineProperty(patterns, MATCHER, { value: matcher });
	return Object.freeze(patterns);
}

export function compiledHere(principal: unknown): boolean {
	return typeof principal === 'object' && principal !== null && Object.hasOwn(principal, MATCHERS);
}

function matchersOf(principal: Principal): PrincipalMatchers {
	if (!Object.hasOwn(principal, MATCHERS)) throw new TypeError('Expected a principal returned by resolvePrincipal');
	return (principal as CompiledPrincipal)[MATCHERS]!;
}

export function matches(patterns: readonly string[], label: string): boolean {
	if (!Object.hasOwn(patterns, MATCHER)) {
		throw new TypeError('Expected the pattern list of a principal returned by resolvePrincipal');
	}
	return covers((patterns as CompiledList)[MATCHER]!, label);
}

/** An invalid `actsFor` is ignored, not rejected: `:` would let it forge a label (`user:a:b`). */
export function createPrincipal(
	input: PrincipalInput,
	onRejected?: (value: unknown, kind: 'pattern' | 'actsFor') => void,
): Principal {
	const id = requirePrincipalId(input.id);
	let actsFor: string | null = null;
	if (input.actsFor !== undefined && input.actsFor !== null) {
		if (isPrincipalId(input.actsFor) && input.actsFor !== id) actsFor = input.actsFor;
		else onRejected?.(input.actsFor, 'actsFor');
	}
	const read = compileMatcher(input.grants?.read, id, actsFor);
	const write = compileMatcher(input.grants?.write, id, actsFor);
	const curate = compileCurate(input.grants?.curate);
	if (onRejected) {
		for (const pattern of read.rejected) onRejected(pattern, 'pattern');
		for (const pattern of write.rejected) onRejected(pattern, 'pattern');
		for (const pattern of curate.rejected) onRejected(pattern, 'pattern');
	}
	const principal = {
		id,
		superUser: input.superUser === true,
		source: input.source || 'harper',
		actsFor,
		read: patternList(read.matcher),
		write: patternList(write.matcher),
	};
	Object.defineProperty(principal, MATCHERS, {
		value: { read: read.matcher, write: write.matcher, curate: curate.matcher },
	});
	return Object.freeze(principal);
}

/** Cleared for customer content: an exact `customer:<org>` grant does not clear, since a flag can name any customer. */
export function readsCustomerContent(principal: Principal): boolean {
	return principal.superUser || matchersOf(principal).read.namespaces.has(CUSTOMER_NAMESPACE);
}

/** Ownership alone never qualifies: an owner can read its own flagged memory without customer clearance. */
export function reviewsCustomerContent(principal: Principal): boolean {
	return (
		readsCustomerContent(principal) &&
		(principal.superUser || matchersOf(principal).write.namespaces.has(CUSTOMER_NAMESPACE))
	);
}

/**
 * Rule 1's label test: any of `labels` matches a read pattern, or the principal is super_user. Missing labels match
 * nothing. Ownership, withdrawal and the customer-content quarantine are memory rules that `canRead` adds on top.
 */
export function canReadLabels(principal: Principal, labels: readonly string[] | null | undefined): boolean {
	const { read } = matchersOf(principal);
	if (principal.superUser) return true;
	return Array.isArray(labels) && labels.some((label) => typeof label === 'string' && covers(read, label));
}

export function isCustomerScope(label: string): boolean {
	return label.startsWith(`${CUSTOMER_NAMESPACE}:`);
}

/**
 * Rule 1 of DESIGN.md. Withdrawn memories stay readable to their owner so the tombstone can be inspected; everyone
 * else sees them as gone. A content flag only removes access, never grants it.
 */
export function canRead(record: ScopedRecord, principal: Principal): boolean {
	if (principal.superUser || record.ownerId === principal.id) return true;
	if (record.status === 'withdrawn') return false;
	if (record.contentFlag && !readsCustomerContent(principal)) return false;
	return canReadLabels(principal, record.scopes);
}

/**
 * The curate grant: a readable memory whose every label a curate pattern covers. No implicit labels and no `user:`
 * patterns, so a memory with any `user:` label is never curatable.
 */
export function curates(record: ScopedRecord, principal: Principal): boolean {
	const { curate } = matchersOf(principal);
	if (curate === NO_LABELS) return false;
	const scopes = record.scopes;
	return (
		Array.isArray(scopes) &&
		scopes.length > 0 &&
		scopes.every((label) => typeof label === 'string' && covers(curate, label)) &&
		canRead(record, principal)
	);
}

/** A delegate reads only through labels, so delegation never opens a memory its own grants do not. */
export function actsAsOwner(record: ScopedRecord, principal: Principal): boolean {
	return (
		record.ownerId === principal.id ||
		(principal.actsFor !== null && record.ownerId === principal.actsFor && canRead(record, principal))
	);
}

export function inOwnView(record: ScopedRecord, principal: Principal): boolean {
	return (
		record.ownerId === principal.id ||
		(principal.actsFor !== null && (record.scopes ?? []).includes(userScope(principal.actsFor)))
	);
}

export function ownViewCondition(principal: Principal): Condition {
	const owned: Condition = { attribute: 'ownerId', comparator: 'equals', value: principal.id };
	if (principal.actsFor === null) return owned;
	return anyOf([owned, { attribute: 'scopes', comparator: 'equals', value: userScope(principal.actsFor) }]);
}

export function canWrite(scopes: readonly string[], principal: Principal): boolean {
	const { write } = matchersOf(principal);
	return principal.superUser || scopes.every((label) => covers(write, label));
}

export function assertWritable(scopes: readonly string[], principal: Principal): void {
	if (!canWrite(scopes, principal)) {
		throw memoryError(
			'Principal is not permitted to write one or more of these scope labels',
			403,
			'scope_not_writable',
		);
	}
}

/** Supersede: every reader of the old memory (by label) must be able to read its replacement. */
export function isSuperset(next: readonly string[], previous: readonly string[]): boolean {
	return previous.every((label) => next.includes(label));
}

/**
 * A delegate's create carrying exactly its principal's label belongs to the principal, so the principal's other
 * delegates can edit it. Any other create stays the writer's, so an uncleared writer can still read and fix it once
 * content-flagged (the owner exemption in `canRead`).
 */
export function createScopesAndOwner(
	scopes: unknown,
	visibility: unknown,
	principal: Principal,
): { scopes: string[]; ownerId: string } {
	const { actsFor } = principal;
	const resolved = normalizeScopes(scopes, visibility, actsFor ?? principal.id);
	const privateToPrincipal = actsFor !== null && resolved.length === 1 && resolved[0] === userScope(actsFor);
	return { scopes: resolved, ownerId: privateToPrincipal ? actsFor : principal.id };
}

/**
 * The scopes a write produces: explicit `scopes` wins over `visibility`; neither means private. Labels are
 * deduplicated and sorted so a retry with the same set in another order produces an identical array.
 */
export function normalizeScopes(scopes: unknown, visibility: unknown, principalId: string): string[] {
	if (scopes !== undefined && scopes !== null) {
		if (!Array.isArray(scopes) || scopes.length === 0) {
			throw badRequest('scopes must be a non-empty array of scope labels', 'invalid_scopes');
		}
		if (!scopes.every(isScopeLabel)) {
			throw badRequest(
				`scope labels must be "global" or "namespace:value", at most ${SCOPE_LABEL_MAX_CHARS} characters, without "*" or whitespace`,
				'invalid_scope_label',
			);
		}
		const unique = [...new Set(scopes)].sort();
		if (unique.length > MAX_SCOPES_PER_MEMORY) {
			throw badRequest(`A memory carries at most ${MAX_SCOPES_PER_MEMORY} scope labels`, 'too_many_scopes');
		}
		return unique;
	}
	if (visibility === undefined || visibility === null || visibility === VISIBILITY_PRIVATE) {
		return [userScope(principalId)];
	}
	if (visibility === VISIBILITY_SHARED) return [GLOBAL_SCOPE];
	throw badRequest(`visibility must be one of: ${VISIBILITY_PRIVATE}, ${VISIBILITY_SHARED}`, 'invalid_visibility');
}

export interface Condition {
	attribute?: string;
	comparator?: string;
	value?: unknown;
	operator?: 'and' | 'or';
	conditions?: Condition[];
}

/** Harper rejects an `or` group with fewer than two conditions. */
export function anyOf(conditions: Condition[]): Condition {
	return conditions.length === 1 ? conditions[0] : { operator: 'or', conditions };
}

/**
 * Rule 5: `canRead` as query conditions, pushed into every search lane before its limit. Harper indexes each
 * element of the `scopes` array and matches an array when any element matches. A namespace wildcard is the
 * half-open range [`ns:`, `ns;`) — exactly the labels with that prefix, since `;` follows `:` — because Harper
 * plans `gelt` from the index where it would scan for `starts_with`. Empty for super_user, who reads everything.
 *
 * The quarantine is a second group rather than a branch of the first, so the label group keeps the finite
 * estimate that lets its index drive a narrow principal's search. `not_equal` is true for rows written before
 * `contentFlagged` existed, where `equals null` would drop them (Harper does not index an absent attribute), and
 * Harper evaluates it as a plain filter: a negated `not_equals` would switch to a full index scan on its first miss.
 */
export function readableConditions(principal: Principal): Condition[] {
	if (principal.superUser) return [];
	const { exact, namespaces } = matchersOf(principal).read;
	const owned: Condition = { attribute: 'ownerId', comparator: 'equals', value: principal.id };
	const labels: Condition[] = [owned];
	for (const label of exact) labels.push({ attribute: 'scopes', comparator: 'equals', value: label });
	for (const namespace of namespaces) {
		labels.push({ attribute: 'scopes', comparator: 'gelt', value: [`${namespace}:`, `${namespace};`] });
	}
	return [anyOf(labels), ...quarantineConditions(principal)];
}

export function quarantineConditions(principal: Principal): Condition[] {
	if (readsCustomerContent(principal)) return [];
	const owned: Condition = { attribute: 'ownerId', comparator: 'equals', value: principal.id };
	return [anyOf([{ attribute: 'contentFlagged', comparator: 'not_equal', value: true }, owned])];
}
