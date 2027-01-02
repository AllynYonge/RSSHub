import { pathToFileURL } from 'node:url';

import type { Context, MiddlewareHandler } from 'hono';

import type { Data } from '@/types';
import logger from '@/utils/logger';

type ApplyPipeline = (ctx: Context, data: Data) => Promise<Data | undefined | void> | Data | undefined | void;

let cachedPath = '';
let cachedModule: Promise<{ applyPipeline: ApplyPipeline }> | undefined;

function loadPipelineModule(middlewarePath: string): Promise<{ applyPipeline: ApplyPipeline }> {
    if (!cachedModule || cachedPath !== middlewarePath) {
        // Keep specifier in a runtime variable so tsdown/rolldown does not try to bundle external mounted code
        const specifier: string = pathToFileURL(middlewarePath).href;
        cachedPath = middlewarePath;
        const promise = import(specifier).then((mod: { applyPipeline?: ApplyPipeline }) => {
            if (typeof mod?.applyPipeline !== 'function') {
                throw new TypeError('Pipeline middleware module must export an applyPipeline function');
            }
            return { applyPipeline: mod.applyPipeline };
        });
        void promise.catch(() => {
            // Never cache failed imports: allow recovery once the external mount becomes available
            if (cachedModule === promise) {
                cachedModule = undefined;
            }
        });
        cachedModule = promise;
    }
    return cachedModule;
}

const middleware: MiddlewareHandler = async (ctx, next) => {
    await next();

    // Only run during unwind, and strictly opt-in via non-empty ?pipeline= with data present
    const pipelineParam = ctx.req.query('pipeline');
    if (!pipelineParam || !pipelineParam.trim()) {
        return;
    }
    const data: Data | undefined = ctx.get('data');
    if (!data) {
        return;
    }
    const middlewarePath = process.env.PIPELINES_MIDDLEWARE_PATH ?? '/app/pipelines/middleware.mjs';
    if (!middlewarePath) {
        return;
    }

    try {
        const { applyPipeline } = await loadPipelineModule(middlewarePath);
        const nextData = await applyPipeline(ctx, data);
        if (nextData && typeof nextData === 'object') {
            ctx.set('data', nextData);
        }
    } catch (error) {
        logger.error(`pipeline middleware hook failed (fail-open): ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
};

export default middleware;
