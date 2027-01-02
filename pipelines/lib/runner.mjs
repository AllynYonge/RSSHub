import { createStepRegistry, runPipelineSteps } from './steps.mjs';
import { mapLimit, makeAbortError, safeErrorMessage, sha256 } from './utils.mjs';

export const STEP_NAME_ALIASES = Object.freeze({
    score: 'aiFilterScore',
    translate: 'aiTranslate',
});

export function parseMinScoreOverride(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return undefined;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 1 || value > 10) {
        return null; // invalid marker
    }
    return value;
}

export function parseBadgeOverride(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return undefined;
    }
    const normalized = String(raw).trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') {
        return true;
    }
    if (normalized === '0' || normalized === 'false') {
        return false;
    }
    return null; // invalid marker
}

/**
 * Resolve ?pipeline= tokens (preset names or comma-separated step names/aliases) into step config objects,
 * applying optional URL overrides without mutating the cached rules configuration.
 */
export function resolvePipelineSteps(pipelineParam, overrides = {}, rules, knownStepTypes, logger = console) {
    const tokens = String(pipelineParam || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
    const steps = [];
    for (const token of tokens) {
        if (Object.hasOwn(rules.presets || {}, token)) {
            for (const presetStep of rules.presets[token]) {
                steps.push({ ...presetStep });
            }
            continue;
        }
        const type = STEP_NAME_ALIASES[token] || token;
        if (knownStepTypes.has(type)) {
            steps.push(type === 'aiFilterScore' ? { type, minScore: rules.defaults.minScore } : { type });
            continue;
        }
        logger.warn(`[pipeline] unknown preset or step "${token}" in ?pipeline= ignored`);
    }

    const minScoreOverride = parseMinScoreOverride(overrides.minScoreRaw);
    if (minScoreOverride === null) {
        logger.warn(`[pipeline] invalid pipeline_min_score="${String(overrides.minScoreRaw).slice(0, 32)}" ignored (expected 1-10)`);
    }
    const badgeOverride = parseBadgeOverride(overrides.badgeRaw);
    if (badgeOverride === null) {
        logger.warn(`[pipeline] invalid pipeline_badge="${String(overrides.badgeRaw).slice(0, 32)}" ignored (expected 0|1|true|false)`);
    }

    for (const step of steps) {
        if (step.type !== 'aiFilterScore') {
            continue;
        }
        if (typeof minScoreOverride === 'number') {
            step.minScore = minScoreOverride;
        }
        if (typeof badgeOverride === 'boolean') {
            step.showScoreBadge = badgeOverride;
        }
    }
    return steps;
}

/**
 * Item-level pipeline runner with Redis per-item caching (handled inside steps), process-local single-flight
 * for in-flight LLM calls, synchronous request budget (default 8000ms) and background continuation that keeps
 * filling aihub:v1:item:* for subsequent refreshes.
 */
export function createPipelineRunner(options = {}) {
    const configLoader = options.configLoader;
    const store = options.store;
    const baseLlm = options.llm;
    if (!store || !baseLlm) {
        throw new TypeError('createPipelineRunner requires store and llm');
    }
    const logger = options.logger || console;
    const registry = options.registry || createStepRegistry();
    const llmInFlight = new Map(); // hash(model + systemPrompt + userText) -> Promise<string>
    const activeTasks = new Set();

    // Wrap LLM client with process-local single-flight so concurrent readers/background tasks never duplicate
    // an identical in-flight model completion for the same item.
    const sharedLlm = {
        chat: (params) => {
            const key = sha256([params.model || '', params.systemPrompt || '', String(params.userText ?? '')].join('\u0000'));
            const existing = llmInFlight.get(key);
            if (existing) {
                return existing;
            }
            const promise = baseLlm.chat(params).finally(() => {
                if (llmInFlight.get(key) === promise) {
                    llmInFlight.delete(key);
                }
            });
            llmInFlight.set(key, promise);
            return promise;
        },
    };

    async function run({ steps, data, defaults, budgetMs }) {
        const sourceItems = Array.isArray(data.item) ? data.item : [];
        const inputItems = sourceItems.map((it) => ({ ...it }));
        if (inputItems.length === 0) {
            return { ...data, item: [], allowEmpty: true };
        }

        const t0 = performance.now();
        const syncBudget = Math.max(100, Number(budgetMs ?? defaults.syncBudgetMs ?? 8000));
        const concurrency = Math.max(1, Math.floor(Number(defaults.concurrency || 3)));
        const model = defaults.model || 'auto/kimi-k3.2-flash';
        const hardBudgetMs = Math.max(syncBudget + 5000, 55000);
        const hardController = new AbortController();
        const hardTimer = setTimeout(() => {
            hardController.abort(makeAbortError(`Background pipeline hard budget ${hardBudgetMs}ms exceeded`));
        }, hardBudgetMs);
        hardTimer.unref?.();

        const done = new Array(inputItems.length).fill(false);
        const outputByIndex = new Array(inputItems.length).fill(undefined);
        const stats = {
            llmCalls: 0,
            itemCacheHits: 0,
            filterErrors: 0,
            translateErrors: 0,
            stepErrors: 0,
            filtered: 0,
            translated: 0,
            translateSkipped: 0,
        };

        const stepTypes = steps.map((s) => s.type).join('->');
        const workPromise = mapLimit(
            inputItems,
            concurrency,
            async (item, index) => {
                const context = {
                    model,
                    defaults,
                    groupConfig: { concurrency },
                    store,
                    llm: sharedLlm,
                    logger,
                    signal: hardController.signal,
                    stats,
                };
                try {
                    const out = await runPipelineSteps([item], steps, context, registry);
                    done[index] = true;
                    outputByIndex[index] = out.length > 0 ? out[0] : null;
                } catch (error) {
                    // Should rarely happen (runPipelineSteps already fails open per step); keep original item.
                    done[index] = true;
                    outputByIndex[index] = item;
                    stats.stepErrors++;
                    logger.warn(`[pipeline] item pipeline unexpected failure, keeping original: ${safeErrorMessage(error)}`);
                }
            },
            {
                signal: hardController.signal,
                onAborted: (_item, index) => {
                    // If hard budget aborts remaining queued items, mark them completed with original fallback.
                    done[index] = true;
                    outputByIndex[index] = inputItems[index];
                    return inputItems[index];
                },
            }
        )
            .catch((error) => {
                logger.error(`[pipeline] background runner error: ${safeErrorMessage(error)}`);
            })
            .finally(() => {
                clearTimeout(hardTimer);
                activeTasks.delete(workPromise);
            });

        activeTasks.add(workPromise);

        let budgetTimer;
        const timedOutMarker = Symbol('sync-budget-timeout');
        const winner = await Promise.race([
            workPromise.then(() => 'completed'),
            new Promise((resolve) => {
                budgetTimer = setTimeout(() => resolve(timedOutMarker), syncBudget);
                budgetTimer.unref?.();
            }),
        ]).finally(() => clearTimeout(budgetTimer));

        const finalItems = [];
        let completedCount = 0;
        for (let i = 0; i < inputItems.length; i++) {
            if (done[i]) {
                completedCount++;
                if (outputByIndex[i]) {
                    finalItems.push(outputByIndex[i]);
                }
            } else {
                // Sync budget exhausted before this item finished: serve original text now (fail-open).
                finalItems.push(inputItems[i]);
            }
        }

        const result = {
            ...data,
            item: finalItems,
            allowEmpty: true,
        };

        const durationMs = Math.round(performance.now() - t0);
        if (winner !== timedOutMarker && completedCount === inputItems.length) {
            logger.info?.(`[pipeline] completed steps=${stepTypes} kept=${finalItems.length}/${inputItems.length} llmCalls=${stats.llmCalls} cacheHits=${stats.itemCacheHits} durationMs=${durationMs}`);
        } else {
            logger.warn(`[pipeline] sync budget ${syncBudget}ms reached for steps=${stepTypes}: served ${completedCount} completed + ${inputItems.length - completedCount} original fallback items in ${durationMs}ms; background continuing to fill item cache`);
        }
        return result;
    }

    return {
        run,
        whenIdle: async () => {
            while (activeTasks.size > 0) {
                await Promise.all([...activeTasks]);
            }
        },
        getInFlightLlmCount: () => llmInFlight.size,
        _configLoader: configLoader,
    };
}
