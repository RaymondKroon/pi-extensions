import type { Context, Message, Usage } from '@earendil-works/pi-ai';

// The byte ceiling bounds local payload size; it is not the model's token budget.
const MAX_CONTEXT_BYTES = 256_000;


// Provider vocabularies and chat templates vary. Estimate ASCII source at
// three bytes/token, weighting multibyte text more heavily than ASCII.
const textTokens = (text: string) => Math.ceil((2 * Buffer.byteLength(text) - text.length) / 3);
const jsonTokens = (value: unknown) => textTokens(JSON.stringify(value) ?? '');

function messageTokens(message: Message): number {
	let tokens = 12; // per-message framing and roles
	if (message.role === 'system') {
		tokens += jsonTokens(message.toolsAdded) + jsonTokens(message.toolsRemoved) + jsonTokens(message.sections);
	}
	if (message.role === 'toolResult') tokens += textTokens(message.toolName) + textTokens(message.toolCallId);
	if (typeof message.content === 'string') return tokens + textTokens(message.content);
	for (const part of message.content) {
		if (part.type === 'text') tokens += textTokens(part.text);
		else if (part.type === 'thinking') tokens += textTokens(part.thinking || '');
		else if (part.type === 'toolCall') tokens += textTokens(part.name) + textTokens(part.id) + jsonTokens(part.arguments);
		else tokens += jsonTokens(part); // workers normally have no images
	}
	return tokens;
}

const validCount = (value: number | undefined): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;

function observedTokens(usage: Usage | undefined): number {
	if (!usage) return 0;
	return Math.max(validCount(usage.totalTokens), validCount(usage.input) + validCount(usage.output) +
		validCount(usage.cacheRead) + validCount(usage.cacheWrite));
}

export function workerContextError(context: Context, contextWindow: number, replyTokens: number, threshold = 0.9, checkpointReserve = 0): string | undefined {
	const bytes = Buffer.byteLength(JSON.stringify(context));
	if (bytes + checkpointReserve * 4 > MAX_CONTEXT_BYTES) {
		return `Worker payload limit reached (${bytes} bytes, Ralph limit ${MAX_CONTEXT_BYTES} bytes); narrow the assignment`;
	}
	const limit = Math.max(0, Math.floor(contextWindow * threshold) - replyTokens - checkpointReserve);
	if (!(threshold >= 0.1 && threshold <= 1) || !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(replyTokens) || replyTokens <= 0 || !limit) {
		return 'Worker context budget unavailable: model window cannot reserve space for a reply';
	}
	// Use actual provider usage as a floor for the corresponding prefix and
	// estimate newer content. A partial or missing usage block must not erase
	// the estimate for an older read. No messages are removed or replayed.
	let tokens = textTokens(context.systemPrompt ?? '') + jsonTokens(context.tools);
	for (const message of context.messages) {
		tokens += messageTokens(message);
		if (message.role === 'assistant' && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
			tokens = Math.max(tokens, observedTokens(message.usage));
		}
	}
	if (tokens > limit) {
		return `Worker context limit reached (estimated ${tokens} input tokens, budget ${limit}; model window ${contextWindow}, reply reserve ${replyTokens}); narrow the assignment`;
	}
}
