import assert from 'node:assert/strict';
import test from 'node:test';

import { createLlmClient } from '../lib/llm.mjs';
import { completionResponse, createLoggerSpy, delay } from './helpers.mjs';

const TEST_KEY = 'unit-test-dummy-key-not-real';

test('llm: sends OpenAI chat completion request with Bearer auth and returns message content', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
        seen.push({ url, init });
        return completionResponse('{"score":8}');
    };
    const llm = createLlmClient({ gatewayUrl: 'http://gateway.test:3425/v1/', gatewayKey: TEST_KEY, fetchImpl });
    const out = await llm.chat({ model: 'auto/kimi-k3.2-flash', systemPrompt: 'sys', userText: 'user' });
    assert.equal(out, '{"score":8}');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://gateway.test:3425/v1/chat/completions');
    assert.equal(seen[0].init.method, 'POST');
    assert.equal(seen[0].init.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.ok(seen[0].init.signal, 'request must carry an AbortSignal');
    const body = JSON.parse(seen[0].init.body);
    assert.equal(body.model, 'auto/kimi-k3.2-flash');
    assert.equal(body.messages[0].content, 'sys');
    assert.equal(body.messages[1].content, 'user');
    assert.deepEqual(body.response_format, { type: 'json_object' });
});

test('llm: retries at most once on 429 and 5xx, never retries 400/401/403', async () => {
    // 500 then 200 -> succeeds in 2 calls
    let calls = 0;
    const retryOnceOk = createLlmClient({
        gatewayKey: TEST_KEY,
        maxRetries: 1,
        fetchImpl: async () => {
            calls++;
            return calls === 1 ? completionResponse('err', 503) : completionResponse('ok');
        },
    });
    assert.equal(await retryOnceOk.chat({ userText: 'x' }), 'ok');
    assert.equal(calls, 2);

    // 429 then 500 -> stops after 2 calls (maxRetries = 1)
    calls = 0;
    const exhaust = createLlmClient({
        gatewayKey: TEST_KEY,
        maxRetries: 1,
        fetchImpl: async () => {
            calls++;
            return completionResponse('rate limited', calls === 1 ? 429 : 502);
        },
    });
    await assert.rejects(exhaust.chat({ userText: 'x' }), (err) => {
        assert.equal(err.status, 502);
        assert.equal(err.retryable, true);
        return true;
    });
    assert.equal(calls, 2);

    // 400 / 401 / 403 -> exactly 1 call, never retried
    for (const status of [400, 401, 403]) {
        calls = 0;
        const noRetry = createLlmClient({
            gatewayKey: TEST_KEY,
            maxRetries: 3,
            fetchImpl: async () => {
                calls++;
                return completionResponse('bad request', status);
            },
        });
        await assert.rejects(noRetry.chat({ userText: 'x' }), (err) => {
            assert.equal(err.status, status);
            assert.equal(err.retryable, false);
            return true;
        });
        assert.equal(calls, 1, `HTTP ${status} must never be retried`);
    }
});

test('llm: retries timeout/network errors once, but never retries caller budget abort or counts it as failure', async () => {
    let calls = 0;
    const timeoutRetry = createLlmClient({
        gatewayKey: TEST_KEY,
        fetchImpl: async () => {
            calls++;
            if (calls === 1) {
                throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
            }
            return completionResponse('recovered');
        },
    });
    assert.equal(await timeoutRetry.chat({ userText: 'x' }), 'recovered');
    assert.equal(calls, 2);

    // Caller aborts while request in-flight
    calls = 0;
    const aborting = createLlmClient({
        gatewayKey: TEST_KEY,
        fetchImpl: async (_url, init) => {
            calls++;
            return new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                });
            });
        },
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(aborting.chat({ userText: 'x', signal: controller.signal }), (err) => {
        assert.equal(err.code, 'aborted');
        return true;
    });
    assert.equal(calls, 1);
    assert.equal(aborting.getCircuitState().consecutiveFailures, 0);
});

test('llm: circuit breaker opens after 3 consecutive service failures for 60s and closes on recovery', async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCalls = 0;
    let shouldFail = true;
    const llm = createLlmClient({
        gatewayKey: TEST_KEY,
        maxRetries: 1,
        failureThreshold: 3,
        cooldownMs: 60000,
        now: () => nowMs,
        logger: createLoggerSpy(),
        fetchImpl: async () => {
            fetchCalls++;
            return shouldFail ? completionResponse('boom', 503) : completionResponse('{"ok":1}');
        },
    });

    // 3 failed logical calls (each retried once -> 6 HTTP attempts)
    for (let i = 0; i < 3; i++) {
        await assert.rejects(llm.chat({ userText: 'fail' }));
    }
    assert.equal(fetchCalls, 6);
    assert.equal(llm.getCircuitState().open, true);

    // 4th call fails fast via circuit breaker without hitting network
    await assert.rejects(llm.chat({ userText: 'fail' }), (err) => {
        assert.equal(err.code, 'circuit_open');
        return true;
    });
    assert.equal(fetchCalls, 6);

    // Still open at 59s, recovers after 60s
    nowMs += 59_000;
    await assert.rejects(llm.chat({ userText: 'fail' }), (err) => err.code === 'circuit_open');
    shouldFail = false;
    nowMs += 2_000;
    assert.equal(await llm.chat({ userText: 'ok' }), '{"ok":1}');
    assert.equal(llm.getCircuitState().open, false);
    assert.equal(llm.getCircuitState().consecutiveFailures, 0);
});

test('llm: 4xx client errors do not trip the service circuit breaker', async () => {
    const llm = createLlmClient({
        gatewayKey: TEST_KEY,
        fetchImpl: async () => completionResponse('bad', 401),
    });
    for (let i = 0; i < 6; i++) {
        await assert.rejects(llm.chat({ userText: 'x' }));
    }
    assert.equal(llm.getCircuitState().open, false);
});

test('llm: concurrency semaphore caps simultaneous HTTP requests at configured limit (default 3)', async () => {
    let active = 0;
    let maxActive = 0;
    const llm = createLlmClient({
        gatewayKey: TEST_KEY,
        concurrency: 3,
        fetchImpl: async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await delay(30);
            active--;
            return completionResponse('ok');
        },
    });
    const results = await Promise.all(Array.from({ length: 10 }, () => llm.chat({ userText: 'x' })));
    assert.equal(results.length, 10);
    assert.equal(maxActive, 3);
});

test('llm: queued semaphore waiter rejects on abort without making HTTP call', async () => {
    let startedHttp = 0;
    const releases = [];
    const llm = createLlmClient({
        gatewayKey: TEST_KEY,
        concurrency: 2,
        maxRetries: 0,
        fetchImpl: async () => {
            startedHttp++;
            await new Promise((resolve) => releases.push(resolve));
            return completionResponse('done');
        },
    });
    const p1 = llm.chat({ userText: '1' });
    const p2 = llm.chat({ userText: '2' });
    // Allow p1/p2 to enter fetch
    await delay(10);
    const queuedAbort = new AbortController();
    const p3 = llm.chat({ userText: '3', signal: queuedAbort.signal });
    await delay(10);
    assert.equal(startedHttp, 2);

    queuedAbort.abort();
    await assert.rejects(p3);
    assert.equal(startedHttp, 2, 'aborted queued waiter must never start HTTP');

    for (const release of releases) {
        release();
    }
    await Promise.all([p1, p2]);
});
