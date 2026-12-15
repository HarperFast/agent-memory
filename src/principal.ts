import { databases, logger } from 'harper';
import { memoryError } from './errors.ts';
import { domain, noteRegistration } from './runtime.ts';
import { createPrincipal, type GrantPatterns, type Principal } from './scopes.ts';

export interface PrincipalResolution {
	id: string;
	grants?: GrantPatterns;
	superUser?: boolean;
	source?: string;
	actsFor?: string | null;
}

/**
 * Maps a request context to a principal. `next()` is the default resolution (the Harper user and its ScopeGrant
 * rows), so a resolver can handle its own credentials and defer everything else.
 * Returning undefined means unauthenticated.
 */
export type PrincipalResolver = (
	context: any,
	next: () => Promise<PrincipalResolution | undefined>,
) => PrincipalResolution | undefined | Promise<PrincipalResolution | undefined>;

export function setPrincipalResolver(fn: PrincipalResolver | undefined): void {
	noteRegistration();
	domain().resolver = fn;
}

export function hasCustomPrincipalResolver(): boolean {
	return domain().resolver !== undefined;
}

function grantRows(): any {
	return (databases as any).memory.ScopeGrant;
}

async function resolveHarperUser(context: any): Promise<PrincipalResolution | undefined> {
	const user = context?.user;
	if (typeof user?.username !== 'string') return undefined;
	if (user.role?.permission?.super_user === true) return { id: user.username, superUser: true };
	const roleName = user.role?.role;
	// Read on every request rather than cached, so revoking a grant takes effect immediately. Each read gets its own
	// context: without one Harper takes the caller's, checks its user against ScopeGrant while its `authorize` is
	// pending, and clears that flag before the caller's own read.
	const [roleGrant, userGrant] = await Promise.all([
		typeof roleName === 'string' ? grantRows().get(`role:${roleName}`, { authorize: false }) : undefined,
		grantRows().get(`user:${user.username}`, { authorize: false }),
	]);
	// A role is shared by many people's agents, so it can never name the one principal they act for.
	if (roleGrant?.actsFor != null) warnRejected(roleGrant.actsFor, 'roleActsFor');
	const grants: GrantPatterns = {
		read: [...(roleGrant?.read ?? []), ...(userGrant?.read ?? [])],
		write: [...(roleGrant?.write ?? []), ...(userGrant?.write ?? [])],
	};
	if (roleGrant?.curate != null || userGrant?.curate != null) {
		grants.curate = [...patternsOf(roleGrant?.curate), ...patternsOf(userGrant?.curate)];
	}
	return { id: user.username, grants, actsFor: userGrant?.actsFor };
}

// A stored value that is not a list grants nothing; createPrincipal reports it as rejected.
function patternsOf(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

// Grants are compiled on every request; warn once per value rather than once per request.
const warnedValues = new Set<string>();
const MAX_WARNED_VALUES = 1000;

const WARNINGS = {
	pattern: 'ignoring invalid scope grant pattern',
	actsFor: 'ignoring invalid actsFor',
	roleActsFor: 'ignoring actsFor on a role ScopeGrant row (only user rows delegate)',
};

function describeRejected(value: unknown): string {
	if (typeof value === 'string') return JSON.stringify(value.length > 200 ? `${value.slice(0, 200)}…` : value);
	if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
	return `<${Array.isArray(value) ? 'array' : typeof value}>`;
}

function warnRejected(value: unknown, kind: keyof typeof WARNINGS): void {
	const text = describeRejected(value);
	const key = `${kind}:${text}`;
	if (warnedValues.has(key) || warnedValues.size >= MAX_WARNED_VALUES) return;
	warnedValues.add(key);
	logger.warn?.(`[agent-memory] ${WARNINGS[kind]} ${text}`);
}

/**
 * The caller behind a request context: the custom resolver's answer, else the Harper user and its `ScopeGrant`
 * rows (the user row may carry `actsFor`). Rejects with a 401 `principal_required` MemoryError when there is no
 * caller; a failed grant read, or a throwing resolver, rejects with its own error.
 */
export async function resolvePrincipal(context: any): Promise<Principal> {
	const resolver = domain().resolver;
	const resolution = resolver
		? await resolver(context, () => resolveHarperUser(context))
		: await resolveHarperUser(context);
	if (!resolution) throw memoryError('Authenticated principal required', 401, 'principal_required');
	return createPrincipal(resolution, warnRejected);
}
