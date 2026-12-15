// Only invoked on an idle, unblocked run after terminal/queued actions have been handled.
export interface CycleFacts {
	policy: 'task' | 'budget';
	completed: boolean;
	planGrew: boolean;
	phaseChanged: boolean;
	overBudget: boolean;
	openWork: boolean;
	freshCompletion: boolean;
	freshPlan: boolean;
	stopping: boolean;
}

export function cycleAction(facts: CycleFacts) {
	if (facts.policy === 'task') {
		if (facts.completed) return 'completed-task';
		if (facts.planGrew) return 'plan-updated';
	} else if (facts.phaseChanged) return 'phase-changed';
	if (facts.overBudget) return 'context-limit';
	if (!facts.stopping && facts.openWork && (facts.freshPlan || (facts.policy === 'budget' && facts.freshCompletion))) return 'continue';
	return undefined;
}
