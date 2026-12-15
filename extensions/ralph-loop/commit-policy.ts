export const COMMIT_POLICIES = ['milestone', 'task', 'manual'] as const;
export type CommitPolicy = typeof COMMIT_POLICIES[number];

export function isCommitPolicy(value: unknown): value is CommitPolicy {
	return COMMIT_POLICIES.some(policy => policy === value);
}
