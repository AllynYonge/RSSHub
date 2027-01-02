import { combineSignals, makeAbortError, resolveUndiciFetch, safeErrorMessage, sleep } from './utils.mjs';

export class LlmError extends Error {
    constructor(message, { code = 'llm_error', status, retryable = false, cause } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'LlmError';
        this.code = code;
        this.status = status;
        this.retryable = retryable;
    }
}

/**
 * Bounded concurrency semaphore that also honors abort signals while waiting in queue.
 */
export function createSemaphore(limit = 3) {
    const maxConcurrent = Math.max(1, Math.floor(Number(limit)) || 1);
    let active = 0;
    const queue = [];

    const pump = () => {
        while (active < maxConcurrent && queue.length > 0) {
            const waiter = queue.shift();
            if (waiter.signal?.aborted) {
                waiter.signal.removeEventListener('abort', waiter.onAbort);
                waiter.reject(waiter.signal.reason || makeAbortError());
                continue;
            }
            active++;
            waiter.signal?.removeEventListener('abort', waiter.onAbort);
            let released = false;
            waiter.resolve(() => {
                if (released) {
                    return;
                }
                released = true;
                active--;
                pump();
            });
        }
    };

    const run = async (fn, signal) => {
        if (signal?.aborted) {
            throw signal.reason || makeAbortError();
        }
        let release;
        if (active < maxConcurrent && queue.length === 0) {
            active++;
            let released = false;
            release = () => {
                if (released) {
                    return;
                }
                released = true;
                active--;
                pump();
            };
        } else {
            release = await new Promise((resolve, reject) => {
                const waiter = { signal, resolve, reject };
                waiter.onAbort = () => {
                    const index = queue.indexOf(waiter);
                    if (index !== -1) {
                        queue.splice(index, 1);
                    }
                    reject(signal.reason || makeAbortError());
                };
                signal?.addEventListener('abort', waiter.onAbort, { once: true });
                queue.push(waiter);
            });
        }
        try {
            return await fn();
        } finally {
            release();
        }
    };

    return { run, activeCount: () => active };
}

/**
 * OpenAI-compatible chat completions client talking directly to the magpie gateway via undici.fetch.
 * - Per-request AbortSignal.timeout (default 15000ms) combined with optional caller budget signal.
 * - Retries at most once (default) and ONLY on 429 / 5xx / timeout / network / empty completion.
 * - NEVER retries 400 / 401 / 403 (or any other non-retryable 4xx).
 * - Circuit breaker opens for cooldownMs (default 60s) after failureThreshold (default 3) consecutive service failures.
 */
export function createLlmClient(options = {}) {
    const logger = options.logger || console;
    const now = options.now || (() => Date.now());
    const fetchFn = resolveUndiciFetch(options.fetchImpl);
    const defaultGatewayUrl = options.gatewayUrl || process.env.MAGPIE_GATEWAY_URL || 'http://127.0.0.1:3425/v1';
    const apiKey = options.gatewayKey !== undefined ? options.gatewayKey : (process.env.MAGPIE_GATEWAY_KEY || '');
    const defaultModel = options.model || 'auto/kimi-k3.2-flash';
    const timeoutMs = options.timeoutMs ?? 15000;
    const maxRetries = options.maxRetries ?? 1;
    const failureThreshold = options.failureThreshold ?? 3;
    const cooldownMs = options.cooldownMs ?? 60000;
    const defaultMaxTokens = options.maxTokens ?? 2048;
    const defaultTemperature = options.temperature !== undefined ? options.temperature : 0.2;
    const defaultReasoningEffort = options.reasoningEffort !== undefined ? options.reasoningEffort : 'low';
    const defaultJsonObject = options.jsonObject !== undefined ? options.jsonObject : true;
    const semaphore = options.semaphore || createSemaphore(options.concurrency ?? 3);

    const state = {
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        openedCount: 0,
    };

    const endpointFor = (overrideUrl) => `${(overrideUrl || defaultGatewayUrl).replace(/\/+$/, '')}/chat/completions`;

    function recordSuccess() {
        state.consecutiveFailures = 0;
    }

    function recordServiceFailure() {
        state.consecutiveFailures++;
        if (state.consecutiveFailures >= failureThreshold && now() >= state.circuitOpenUntil) {
            state.circuitOpenUntil = now() + cooldownMs;
            state.openedCount++;
            state.consecutiveFailures = 0;
            logger.warn(`[pipeline] LLM circuit breaker opened for ${Math.round(cooldownMs / 1000)}s after ${failureThreshold} consecutive failures`);
        }
    }

    async function performAttempt(endpoint, body, headers, requestTimeoutMs, externalSignal) {
        const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
        const signal = combineSignals([timeoutSignal, externalSignal]);
        let response;
        try {
            response = await fetchFn(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal,
            });
        } catch (error) {
            if (externalSignal?.aborted) {
                throw new LlmError('AI request aborted by caller budget', { code: 'aborted', retryable: false, cause: error });
            }
            const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
            throw new LlmError(isTimeout ? `AI request timed out after ${requestTimeoutMs}ms` : `AI network error: ${error?.code || error?.cause?.code || 'fetch failed'}`, {
                code: isTimeout ? 'timeout' : 'network',
                retryable: true,
                cause: error,
            });
        }

        const status = response.status;
        const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
        if (!ok) {
            let snippet = '';
            try {
                if (typeof response.text === 'function') {
                    snippet = (await response.text()).slice(0, 200);
                } else {
                    await response.body?.cancel?.();
                }
            } catch {
                // Ignore body read errors
            }
            const retryable = status === 429 || (status >= 500 && status <= 599);
            throw new LlmError(`AI gateway HTTP ${status}${snippet ? `: ${snippet.replaceAll(/\s+/g, ' ').slice(0, 160)}` : ''}`, {
                code: 'http',
                status,
                retryable,
            });
        }

        let payload;
        try {
            payload = await response.json();
        } catch (error) {
            if (externalSignal?.aborted) {
                throw new LlmError('AI response body aborted by caller budget', { code: 'aborted', retryable: false, cause: error });
            }
            throw new LlmError('AI gateway returned non-JSON response', { code: 'bad_response', retryable: true, cause: error });
        }
        const content = payload?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
            throw new LlmError('AI gateway returned empty message content', { code: 'empty_content', retryable: true });
        }
        return content;
    }

    async function chat(params = {}) {
        const signal = params.signal;
        if (signal?.aborted) {
            throw new LlmError('AI request aborted before start', { code: 'aborted', retryable: false });
        }
        if (now() < state.circuitOpenUntil) {
            throw new LlmError(`AI circuit breaker is open for another ${Math.ceil((state.circuitOpenUntil - now()) / 1000)}s`, { code: 'circuit_open', retryable: false });
        }

        const endpoint = endpointFor(params.gatewayUrl);
        const model = params.model || defaultModel;
        const systemPrompt = typeof params.systemPrompt === 'string' ? params.systemPrompt : '';
        const messages = [];
        if (systemPrompt) {
            messages.push({ role: 'system', content: systemPrompt });
        }
        messages.push({ role: 'user', content: String(params.userText ?? '') });

        const body = {
            model,
            messages,
            max_tokens: params.maxTokens || defaultMaxTokens,
        };
        const temperature = params.temperature !== undefined ? params.temperature : defaultTemperature;
        if (typeof temperature === 'number') {
            body.temperature = temperature;
        }
        const reasoningEffort = params.reasoningEffort !== undefined ? params.reasoningEffort : defaultReasoningEffort;
        if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
            body.reasoning_effort = reasoningEffort;
        }
        const jsonObject = params.jsonObject !== undefined ? params.jsonObject : defaultJsonObject;
        if (jsonObject) {
            body.response_format = { type: 'json_object' };
        }

        const headers = { 'content-type': 'application/json' };
        if (apiKey) {
            headers.authorization = `Bearer ${apiKey}`;
        }
        const requestTimeoutMs = params.timeoutMs || timeoutMs;

        return semaphore.run(async () => {
            let lastError;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                if (signal?.aborted) {
                    throw new LlmError('AI request aborted by caller budget', { code: 'aborted', retryable: false });
                }
                try {
                    const content = await performAttempt(endpoint, body, headers, requestTimeoutMs, signal);
                    recordSuccess();
                    return content;
                } catch (error) {
                    const llmError = error instanceof LlmError ? error : new LlmError(`AI request failed: ${safeErrorMessage(error)}`, { retryable: false, cause: error });
                    lastError = llmError;
                    if (llmError.code === 'aborted' || signal?.aborted) {
                        throw llmError.code === 'aborted' ? llmError : new LlmError('AI request aborted by caller budget', { code: 'aborted', retryable: false, cause: error });
                    }
                    if (llmError.retryable && attempt < maxRetries) {
                        try {
                            await sleep(params.retryBackoffMs ?? 250, signal);
                        } catch {
                            throw new LlmError('AI retry backoff aborted by caller budget', { code: 'aborted', retryable: false });
                        }
                        continue;
                    }
                    // Only upstream/service failures trip the circuit breaker; 4xx client rejections fail fast without poisoning it.
                    if (llmError.retryable) {
                        recordServiceFailure();
                    }
                    throw llmError;
                }
            }
            throw lastError || new LlmError('AI request failed');
        }, signal);
    }

    return {
        chat,
        semaphore,
        getCircuitState: () => ({
            consecutiveFailures: state.consecutiveFailures,
            open: now() < state.circuitOpenUntil,
            circuitOpenUntil: state.circuitOpenUntil,
            openedCount: state.openedCount,
        }),
        resetCircuit: () => {
            state.consecutiveFailures = 0;
            state.circuitOpenUntil = 0;
        },
    };
}
