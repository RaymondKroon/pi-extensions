import { expect, test } from 'bun:test';
import { cycleAction, type CycleFacts } from './cycle-policy.ts';
import { findingKey, scoreHandoff } from './progress.ts';

const facts: CycleFacts = {
	policy: 'budget',
	completed: true,
	planGrew: false,
	phaseChanged: false,
	overBudget: false,
	openWork: true,
	freshCompletion: true,
	freshPlan: false,
	stopping: false
};

test('phase and isolation boundaries outrank context pressure and continuations', () => {
	expect(cycleAction(facts)).toBe('continue');
	expect(cycleAction({ ...facts, freshCompletion: false })).toBeUndefined();
	expect(cycleAction({ ...facts, stopping: true })).toBeUndefined();
	expect(cycleAction({ ...facts, openWork: false })).toBeUndefined();
	expect(cycleAction({ ...facts, overBudget: true })).toBe('context-limit');
	expect(cycleAction({ ...facts, overBudget: true, phaseChanged: true })).toBe('phase-changed');
	expect(cycleAction({ ...facts, overBudget: true, policy: 'task' })).toBe('completed-task');
	expect(cycleAction({ ...facts, policy: 'task', completed: false, planGrew: true })).toBe('plan-updated');
});

test('an initial plan earns a continuation under either policy, not a context cut', () => {
	for (const policy of ['budget', 'task'] as const) {
		const plan = { ...facts, policy, completed: false, freshCompletion: false, freshPlan: true };
		expect(cycleAction(plan)).toBe('continue');
		expect(cycleAction({ ...plan, overBudget: true })).toBe('context-limit');
		expect(cycleAction({ ...plan, stopping: true })).toBeUndefined();
	}
});

test('only new evidence resets the streak; replaying a handoff has no effect', () => {
	const failure = findingKey('4', 'bun test', 'Failed');
	const equivalent = findingKey('4', '  bun   test ', 'failed ');
	const pass = findingKey('4', 'bun test', 'Passed');
	let p = scoreHandoff(undefined, 1, [failure]);
	expect(p.streak).toBe(0);
	p = scoreHandoff(p, 2, ['source:partial']);
	expect(p.streak).toBe(0);
	p = scoreHandoff(p, 3, [equivalent, 'source:partial']);
	expect(p.streak).toBe(1);
	p = scoreHandoff(p, 4, []);
	expect(p.streak).toBe(2);
	expect(scoreHandoff(p, 4, [pass])).toBe(p);
	p = scoreHandoff(p, 5, [pass]);
	expect(p.streak).toBe(0);
	expect(p.reason).toContain('self-reported');
	expect(scoreHandoff(p, 6, [failure]).streak).toBe(1);
});
