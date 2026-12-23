export const configScopes = ['directory', 'global', 'session'] as const;
export type ConfigScope = typeof configScopes[number];
export const scopeNames = { directory: 'Directory', global: 'Global', session: 'Session', builtIn: 'Default' } as const;
export const UNSET = 'unset';

// null masks a legacy value in this same scope. It is not a setting and does
// not block resolution from a lower scope. New profiles need no tombstone.
export type SettingOverrides = Record<string, string | null>;

export function storedOverrides(raw: unknown): SettingOverrides {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
	return Object.fromEntries(Object.entries(raw).filter(([, value]) => value === null || typeof value === 'string'));
}

export function layer(legacy: Record<string, string>, saved: SettingOverrides) {
	return { ...legacy, ...saved };
}

export function overrideValue(profile: SettingOverrides, key: string): string | undefined {
	return Object.hasOwn(profile, key) ? profile[key] ?? undefined : undefined;
}

const precedence = ['session', 'directory', 'global', 'builtIn'] as const;
export function resolveSetting(profiles: Record<ConfigScope | 'builtIn', SettingOverrides>, key: string,
	valid: (value: string) => boolean, fallbackKey = key) {
	for (const scope of precedence) {
		const profile = profiles[scope];
		const exact = overrideValue(profile, key);
		if (exact !== undefined && valid(exact)) return { value: exact, scope, key };
	}
	// Defaults fill missing models; they never shadow an explicit model override.
	if (fallbackKey !== key) {
		for (const scope of precedence) {
			const value = overrideValue(profiles[scope], fallbackKey);
			if (value !== undefined && valid(value)) return { value, scope, key: fallbackKey };
		}
	}
	return undefined;
}

export function changeOverride(profile: SettingOverrides, key: string, value: string | undefined, masksLegacy: boolean): SettingOverrides {
	const next = { ...profile };
	if (value !== undefined || masksLegacy) next[key] = value ?? null;
	else delete next[key];
	return next;
}
