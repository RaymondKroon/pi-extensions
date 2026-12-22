// Keep activation and worker tool selection in sync without excluding unrelated
// extensions just because their name also starts with "ralph_".
export const DELEGATE = 'ralph_delegate';
export const CYCLE_TOOL_NAME = 'ralph_cycle';
export const RALPH_TOOL_NAMES = ['ralph_todo', 'ralph_goal', 'ralph_request_decision', 'ralph_resolve_decision', CYCLE_TOOL_NAME];

export function isRalphTool(name: string) {
	return name === DELEGATE || RALPH_TOOL_NAMES.includes(name);
}
