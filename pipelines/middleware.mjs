import { createConfigLoader } from './lib/config.mjs';
import { createLlmClient } from './lib/llm.mjs';
import { createPipelineRunner, resolvePipelineSteps } from './lib/runner.mjs';
import { createStore } from './lib/store.mjs';
import { createStepRegistry } from './lib/steps.mjs';

/**
 * Factory exported for tests/DI and for the production applyPipeline below.
 * Never mutates input `data`; returns a new Data object (or the untouched input when nothing applies).
 */
export function createApplyPipeline({ configLoader, store, llm, registry = createStepRegistry(), logger = console, runner } = {}) {
    const actualRunner = runner || createPipelineRunner({ configLoader, store, llm, registry, logger });

    return async function applyPipeline(ctx, data) {
        if (!data || typeof data !== 'object') {
            return data;
        }
        const query = ctx?.req?.query;
        const pipelineParam = typeof query === 'function' ? query.call(ctx.req, 'pipeline') : undefined;
        if (!pipelineParam || !String(pipelineParam).trim()) {
            return data;
        }

        const minScoreRaw = query.call(ctx.req, 'pipeline_min_score');
        const badgeRaw = query.call(ctx.req, 'pipeline_badge');
        const rules = configLoader.getRules();
        const steps = resolvePipelineSteps(String(pipelineParam), { minScoreRaw, badgeRaw }, rules, new Set(registry.keys()), logger);
        if (steps.length === 0) {
            logger.warn(`[pipeline] ?pipeline=${String(pipelineParam).slice(0, 64)} resolved to no valid steps; returning original data`);
            return data;
        }

        return actualRunner.run({
            steps,
            data,
            defaults: rules.defaults,
            budgetMs: rules.defaults.syncBudgetMs || 8000,
        });
    };
}

const defaultLogger = console;
const defaultConfigLoader = createConfigLoader({ logger: defaultLogger });
const defaultStore = createStore({ logger: defaultLogger });
const defaultLlm = createLlmClient({
    logger: defaultLogger,
    timeoutMs: 15000,
    maxRetries: 1,
    failureThreshold: 3,
    cooldownMs: 60000,
    concurrency: 3,
});
const defaultRegistry = createStepRegistry();

export const applyPipeline = createApplyPipeline({
    configLoader: defaultConfigLoader,
    store: defaultStore,
    llm: defaultLlm,
    registry: defaultRegistry,
    logger: defaultLogger,
});
