import { readFileSync, statSync } from 'node:fs';

import { clamp, isPlainObject, safeErrorMessage } from './utils.mjs';

export const DEFAULTS = Object.freeze({
    model: 'auto/kimi-k3.2-flash',
    minScore: 5,
    concurrency: 3,
    requestTimeoutMs: 15000,
    maxRetries: 1,
    breakerFailureThreshold: 3,
    breakerCooldownMs: 60000,
    maxTokens: 2048,
    reasoningEffort: 'low',
    temperature: 0.2,
    chineseRatioThreshold: 0.35,
    syncBudgetMs: 8000,
});

export const STEP_ALIASES = Object.freeze({
    score: 'aiFilterScore',
    translate: 'aiTranslate',
});

const PRESET_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function normalizeStep(step, defaults, presetName) {
    const raw = typeof step === 'string' ? { type: step } : step;
    if (!isPlainObject(raw) || typeof raw.type !== 'string' || !raw.type.trim()) {
        throw new Error(`Preset "${presetName}" pipeline entries must be strings or objects with a string "type"`);
    }
    const rawType = raw.type.trim();
    const resolvedType = STEP_ALIASES[rawType] || rawType;
    const normalized = { ...raw, type: resolvedType };
    if (normalized.type === 'aiFilterScore') {
        const minScore = normalized.minScore ?? defaults.minScore;
        if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 1 || minScore > 10) {
            throw new Error(`Preset "${presetName}" aiFilterScore minScore must be a number between 1 and 10`);
        }
        normalized.minScore = minScore;
        if (normalized.showScoreBadge !== undefined && typeof normalized.showScoreBadge !== 'boolean') {
            throw new Error(`Preset "${presetName}" aiFilterScore showScoreBadge must be a boolean`);
        }
    }
    if (normalized.prompt !== undefined && typeof normalized.prompt !== 'string') {
        throw new Error(`Preset "${presetName}" ${normalized.type} prompt must be a string`);
    }
    if (normalized.type === 'aiTranslate' && normalized.keepOriginalTitle !== undefined && typeof normalized.keepOriginalTitle !== 'boolean') {
        throw new Error(`Preset "${presetName}" aiTranslate keepOriginalTitle must be a boolean`);
    }
    return normalized;
}

export function emptyRules() {
    return {
        defaults: { ...DEFAULTS },
        presets: {},
    };
}

export function normalizeRules(raw) {
    if (!isPlainObject(raw)) {
        throw new Error('rules.json root must be a JSON object');
    }
    if (raw.presets !== undefined && !isPlainObject(raw.presets)) {
        throw new Error('rules.json "presets" must be an object');
    }
    if (raw.defaults !== undefined && !isPlainObject(raw.defaults)) {
        throw new Error('rules.json "defaults" must be an object');
    }

    const defaults = { ...DEFAULTS };
    const rawDefaults = raw.defaults || {};
    if (typeof rawDefaults.model === 'string' && rawDefaults.model.trim()) {
        defaults.model = rawDefaults.model.trim();
    }
    const numberFields = [
        ['minScore', 1, 10],
        ['concurrency', 1, 32],
        ['requestTimeoutMs', 500, 120000],
        ['maxRetries', 0, 3],
        ['breakerFailureThreshold', 1, 20],
        ['breakerCooldownMs', 1000, 600000],
        ['maxTokens', 128, 32000],
        ['temperature', 0, 2],
        ['chineseRatioThreshold', 0, 1],
        ['syncBudgetMs', 100, 60000],
    ];
    for (const [field, min, max] of numberFields) {
        if (rawDefaults[field] !== undefined) {
            const value = Number(rawDefaults[field]);
            if (!Number.isFinite(value)) {
                throw new Error(`defaults.${field} must be a finite number`);
            }
            defaults[field] = field === 'concurrency' || field === 'maxRetries' || field === 'breakerFailureThreshold' ? Math.round(clamp(value, min, max)) : clamp(value, min, max);
        }
    }
    if (typeof rawDefaults.reasoningEffort === 'string') {
        defaults.reasoningEffort = rawDefaults.reasoningEffort;
    } else if (rawDefaults.reasoningEffort === null) {
        defaults.reasoningEffort = null;
    }

    const presets = {};
    for (const [presetName, rawPreset] of Object.entries(raw.presets || {})) {
        if (!PRESET_NAME_RE.test(presetName)) {
            throw new Error(`Invalid preset name "${presetName}" (allowed: letters, digits, underscore, hyphen)`);
        }
        const rawSteps = Array.isArray(rawPreset) ? rawPreset : isPlainObject(rawPreset) && Array.isArray(rawPreset.pipeline) ? rawPreset.pipeline : null;
        if (!rawSteps) {
            throw new Error(`Preset "${presetName}" must be an array of steps (or an object with a "pipeline" array)`);
        }
        presets[presetName] = rawSteps.map((step) => normalizeStep(step, defaults, presetName)).filter((step) => step.enabled !== false);
    }

    return { defaults, presets };
}

/**
 * Hot-reloading rules.json loader keyed by stat.mtimeMs + stat.size.
 * On missing file or syntax/schema errors, keeps the last valid config and logs an error (never throws).
 */
export function createConfigLoader({ configPath, logger = console, env = process.env } = {}) {
    const state = {
        mtimeMs: null,
        size: null,
        config: null,
        lastError: null,
    };

    const resolvePath = () => configPath || env.PIPELINES_CONFIG_PATH || '/app/pipelines/config/rules.json';

    function getRules({ force = false } = {}) {
        const filePath = resolvePath();
        let stat;
        try {
            stat = statSync(filePath);
        } catch (error) {
            if (!state.config) {
                const message = `rules.json stat failed (${safeErrorMessage(error)}); using empty presets config`;
                if (state.lastError !== message) {
                    logger.error(`[pipeline] ${message}`);
                    state.lastError = message;
                }
            }
            return state.config || emptyRules();
        }

        if (!force && state.mtimeMs === stat.mtimeMs && state.size === stat.size) {
            return state.config || emptyRules();
        }

        state.mtimeMs = stat.mtimeMs;
        state.size = stat.size;
        try {
            const text = readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(text);
            const normalized = normalizeRules(parsed);
            state.config = normalized;
            state.lastError = null;
            logger.info?.(`[pipeline] loaded ${filePath} presets=${Object.keys(normalized.presets).join(',') || '(none)'}`);
            return state.config;
        } catch (error) {
            const message = `rules.json load/validation failed: ${safeErrorMessage(error)}; keeping ${state.config ? 'last valid config' : 'empty fallback'}`;
            if (state.lastError !== message) {
                logger.error(`[pipeline] ${message}`);
                state.lastError = message;
            }
            return state.config || emptyRules();
        }
    }

    return { getRules, resolvePath };
}
