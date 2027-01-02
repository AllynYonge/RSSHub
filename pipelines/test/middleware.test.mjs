import assert from 'node:assert/strict';
import test from 'node:test';

import { createApplyPipeline } from '../middleware.mjs';
import { normalizeRules } from '../lib/config.mjs';
import { createLlmClient } from '../lib/llm.mjs';
import { createPipelineRunner, parseBadgeOverride, parseMinScoreOverride, resolvePipelineSteps } from '../lib/runner.mjs';
import { createStore } from '../lib/store.mjs';
import { createStepRegistry } from '../lib/steps.mjs';
import { completionResponse, createLoggerSpy, delay, FakeRedis, makeDataItem } from './helpers.mjs';

const SCORE_PROMPT = 'Custom test score prompt {"score": n, "reason": "..."}';

function makeQueryCtx(query = {}) {
    return {
        req: {
            query(name) {
                return query[name];
            },
        },
    };
}

function deepFreezeData(data) {
    for (const item of data.item || []) {
        Object.freeze(item);
    }
    if (data.item) {
        Object.freeze(data.item);
    }
    return Object.freeze(data);
}

function makeDataFixture() {
    return {
        title: 'Twitter @lauren',
        link: 'https://x.com/poteto',
        description: 'upstream feed',
        item: [
            makeDataItem({ id: '1', title: 'First deep AI coding insight', description: '<p>Great engineering detail one</p><hr><small>2027-01-01T10:00:00Z</small>', pubDate: '2027-01-01T10:00:00Z' }),
            makeDataItem({ id: '2', title: 'Noise promotion tweet', description: '<p>Pure spam promotion</p><hr><small>2027-01-01T11:00:00Z</small>', pubDate: '2027-01-01T11:00:00Z' }),
            makeDataItem({ id: '3', title: 'Second useful engineering post', description: '<p>Measured performance gains</p><hr><small>2027-01-01T12:00:00Z</small>', pubDate: '2027-01-01T12:00:00Z' }),
        ],
    };
}

function defaultRules() {
    return normalizeRules({
        defaults: { model: 'auto/kimi-k3.2-flash', minScore: 5, syncBudgetMs: 8000 },
        presets: {
            default: [
                { type: 'aiFilterScore', minScore: 5, showScoreBadge: true, prompt: SCORE_PROMPT },
                { type: 'aiTranslate', keepOriginalTitle: false, includeOriginalTitleInDescription: true },
            ],
            translateOnly: [{ type: 'aiTranslate' }],
        },
    });
}

function buildHarness({ rules = defaultRules(), chatImpl, now } = {}) {
    const fakeRedis = new FakeRedis(now);
    const logger = createLoggerSpy();
    const store = createStore({ redisClient: fakeRedis, logger, ...(now ? { now } : {}) });
    const chatCalls = [];
    const baseLlm = {
        chat: async (params) => {
            chatCalls.push(params);
            if (chatImpl) {
                return chatImpl(params, chatCalls.length);
            }
            if (params.systemPrompt === SCORE_PROMPT || params.systemPrompt.includes('{"score"')) {
                const low = params.userText.toLowerCase().includes('spam') || params.userText.toLowerCase().includes('noise');
                return JSON.stringify({ score: low ? 2 : 8, reason: low ? '纯推广低信息量' : '有实质工程细节与参考价值的分享' });
            }
            const parsed = JSON.parse(params.userText);
            return JSON.stringify({ title: `中译题：${parsed.title}`, translation: `中文译文正文，对应“${parsed.text.split('\n').pop()}”的流畅表达。` });
        },
    };
    const registry = createStepRegistry();
    const configLoader = { getRules: () => rules };
    const runner = createPipelineRunner({ configLoader, store, llm: baseLlm, registry, logger });
    const applyPipeline = createApplyPipeline({ configLoader, store, llm: baseLlm, registry, logger, runner });
    return { applyPipeline, runner, store, fakeRedis, logger, chatCalls, baseLlm, rules };
}

function scoreCallsOf(chatCalls) {
    return chatCalls.filter((c) => c.systemPrompt === SCORE_PROMPT || c.systemPrompt.includes('{"score"'));
}
function translateCallsOf(chatCalls) {
    return chatCalls.filter((c) => c.systemPrompt !== SCORE_PROMPT && !c.systemPrompt.includes('{"score"'));
}

test('override parsers: min_score and badge parsing rules', () => {
    assert.equal(parseMinScoreOverride('1'), 1);
    assert.equal(parseMinScoreOverride('10'), 10);
    assert.equal(parseMinScoreOverride('0'), null);
    assert.equal(parseMinScoreOverride('11'), null);
    assert.equal(parseMinScoreOverride('abc'), null);
    assert.equal(parseMinScoreOverride(undefined), undefined);

    assert.equal(parseBadgeOverride('1'), true);
    assert.equal(parseBadgeOverride('true'), true);
    assert.equal(parseBadgeOverride('TRUE'), true);
    assert.equal(parseBadgeOverride('0'), false);
    assert.equal(parseBadgeOverride('false'), false);
    assert.equal(parseBadgeOverride('maybe'), null);
    assert.equal(parseBadgeOverride(''), undefined);
});

test('resolvePipelineSteps: presets, comma-separated aliases/canonical names, unknown tokens warned & ignored', () => {
    const rules = defaultRules();
    const logger = createLoggerSpy();
    const known = new Set(['aiFilterScore', 'aiTranslate']);

    const presetSteps = resolvePipelineSteps('default', {}, rules, known, logger);
    assert.deepEqual(presetSteps.map((s) => s.type), ['aiFilterScore', 'aiTranslate']);

    const aliasSteps = resolvePipelineSteps('score,translate', { minScoreRaw: '7', badgeRaw: 'false' }, rules, known, logger);
    assert.deepEqual(aliasSteps.map((s) => s.type), ['aiFilterScore', 'aiTranslate']);
    assert.equal(aliasSteps[0].minScore, 7);
    assert.equal(aliasSteps[0].showScoreBadge, false);

    const canonical = resolvePipelineSteps('aiFilterScore,aiTranslate', {}, rules, known, logger);
    assert.deepEqual(canonical.map((s) => s.type), ['aiFilterScore', 'aiTranslate']);

    const mixed = resolvePipelineSteps('score,nonexistentStep,translate,alsoMissingPreset', {}, rules, known, logger);
    assert.deepEqual(mixed.map((s) => s.type), ['aiFilterScore', 'aiTranslate']);
    assert.ok(logger.warnings.some((w) => w.includes('nonexistentStep')));

    const none = resolvePipelineSteps('doesNotExist', {}, rules, known, logger);
    assert.deepEqual(none, []);
});

test('applyPipeline: no pipeline param returns exact input unchanged without any LLM or Redis writes', async () => {
    const { applyPipeline, chatCalls, fakeRedis } = buildHarness();
    const data = makeDataFixture();
    assert.equal(await applyPipeline(makeQueryCtx({}), data), data);
    assert.equal(await applyPipeline(makeQueryCtx({ pipeline: '   ' }), data), data);
    assert.equal(chatCalls.length, 0);
    assert.equal(fakeRedis.calls.length, 0);
});

test('applyPipeline: preset default filters, scores with badge on top, translates without trailing timestamp, keeps original HTML and never mutates input data', async () => {
    const { applyPipeline, fakeRedis } = buildHarness();
    const input = makeDataFixture();
    const snapshotBefore = JSON.stringify(input);
    deepFreezeData(input);

    const out = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), input);
    assert.notEqual(out, input, 'must return a new Data object');
    assert.equal(JSON.stringify(input), snapshotBefore, 'input data must not be mutated');
    assert.equal(out.allowEmpty, true);
    assert.equal(out.title, input.title);

    // Item 2 scored 2 (< minScore 5) filtered; items 1 and 3 kept
    assert.equal(out.item.length, 2);
    assert.deepEqual(out.item.map((i) => i.guid), ['1', '3']);

    for (const item of out.item) {
        const desc = item.description;
        assert.ok(desc.startsWith('<p class="ai-score-badge">'), 'badge must be at very top');
        const badgeIdx = desc.indexOf('ai-score-badge');
        const zhIdx = desc.indexOf('ai-zh-translation');
        const hrIdx = desc.indexOf('<hr/>');
        const origTitleIdx = desc.indexOf('ai-original-title');
        assert.ok(badgeIdx < zhIdx && zhIdx < hrIdx && hrIdx < origTitleIdx);
        const zhBlock = desc.slice(zhIdx, hrIdx);
        assert.ok(!/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(zhBlock), 'Chinese block must not contain timestamp');
        assert.ok(desc.includes('<small>'), 'original <small> timestamp preserved below <hr>');
        const originalMatch = input.item.find((i) => i.guid === item.guid);
        assert.ok(desc.endsWith(originalMatch.description), 'original English HTML preserved verbatim at end');
        assert.ok(!('aiScore' in item) && !('_badge' in item), 'no internal temp properties on item');
    }

    // Every written Redis key uses aihub:v1:item:* with TTL 7d and zero rsshub:* keys touched
    const itemKeys = fakeRedis.keysByPrefix('aihub:v1:item:');
    assert.ok(itemKeys.length >= 5);
    for (const key of itemKeys) {
        const ttl = fakeRedis.ttlSeconds(key);
        assert.ok(ttl > 0 && ttl <= 604800, `key ${key} must have positive TTL <= 604800, got ${ttl}`);
    }
    assert.equal(fakeRedis.keysByPrefix('rsshub:').length, 0);
});

test('applyPipeline: URL overrides pipeline_min_score and pipeline_badge take effect and reuse cached scores', async () => {
    const { applyPipeline, chatCalls } = buildHarness();

    // Default preset minScore=5 filters the score-2 item
    const baseOut = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    assert.equal(baseOut.item.length, 2);

    // pipeline_min_score=1 keeps all 3 items using ALREADY CACHED scores (only 1 new translation LLM call for item 2)
    const scoreCallsBefore = scoreCallsOf(chatCalls).length;
    const outMin1 = await applyPipeline(makeQueryCtx({ pipeline: 'default', pipeline_min_score: '1' }), makeDataFixture());
    assert.equal(outMin1.item.length, 3);
    assert.equal(scoreCallsOf(chatCalls).length, scoreCallsBefore, 'lowering minScore must reuse cached scores without new score LLM calls');
    for (const item of outMin1.item) {
        assert.ok(item.description.startsWith('<p class="ai-score-badge">'));
    }

    // pipeline_badge=0 hides badge, still filters/translates
    const outBadge0 = await applyPipeline(makeQueryCtx({ pipeline: 'default', pipeline_badge: '0' }), makeDataFixture());
    assert.equal(outBadge0.item.length, 2);
    assert.ok(outBadge0.item.every((i) => !i.description.includes('ai-score-badge')));
    assert.ok(outBadge0.item.every((i) => i.description.includes('ai-zh-translation')));

    // pipeline_badge=true forces badge on preset that had badge disabled via override chain, and invalid overrides ignored
    const outInvalid = await applyPipeline(makeQueryCtx({ pipeline: 'score', pipeline_min_score: 'abc', pipeline_badge: 'maybe' }), makeDataFixture());
    assert.ok(outInvalid.item.every((i) => !i.description.includes('ai-score-badge')), 'score alias default has showScoreBadge=false');

    const outForce = await applyPipeline(makeQueryCtx({ pipeline: 'score', pipeline_badge: 'true' }), makeDataFixture());
    assert.ok(outForce.item.every((i) => i.description.startsWith('<p class="ai-score-badge">')));
});

test('applyPipeline: unknown presets/steps warn and pass through original data safely; comma aliases work', async () => {
    const { applyPipeline, logger, chatCalls } = buildHarness();
    const input = makeDataFixture();
    const unknownOut = await applyPipeline(makeQueryCtx({ pipeline: 'noSuchPreset' }), input);
    assert.equal(unknownOut, input, 'all-unknown pipeline tokens must safely return original data');
    assert.equal(chatCalls.length, 0);
    assert.ok(logger.warnings.some((w) => w.includes('noSuchPreset')));

    const aliasOut = await applyPipeline(makeQueryCtx({ pipeline: 'score,translate', pipeline_min_score: '9' }), makeDataFixture());
    assert.ok(aliasOut.item.length <= 3);
    assert.ok(aliasOut.item.every((i) => i.description.includes('ai-zh-translation')));

    const onlyTr = await applyPipeline(makeQueryCtx({ pipeline: 'translateOnly' }), makeDataFixture());
    assert.equal(onlyTr.item.length, 3, 'translateOnly preset must not filter items');
    assert.ok(onlyTr.item.every((i) => !i.description.includes('ai-score-badge')));
});

test('applyPipeline: all items filtered out sets allowEmpty:true, and AI failures fail-open without dirty cache', async () => {
    const { applyPipeline } = buildHarness({
        chatImpl: ({ systemPrompt }) => (systemPrompt.includes('{"score"') ? '{"score": 1, "reason": "all low"}' : '{"title":"t","translation":"x"}'),
    });
    const filtered = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    assert.equal(filtered.item.length, 0);
    assert.equal(filtered.allowEmpty, true);

    const failKeysBefore = [];
    const failHarness = buildHarness({
        chatImpl: () => {
            throw new Error('gateway down');
        },
    });
    const failOpenOut = await failHarness.applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    assert.equal(failOpenOut.item.length, 3, 'AI failure must fail open and keep all items');
    assert.equal(failHarness.fakeRedis.keysByPrefix('aihub:v1:item:').length, failKeysBefore.length, 'failures must never write dirty item cache');
});

test('applyPipeline: warm second call is millisecond cache hit with zero additional LLM calls', async () => {
    const { applyPipeline, chatCalls } = buildHarness();
    const first = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    const callsAfterFirst = chatCalls.length;
    assert.ok(callsAfterFirst > 0);

    const t0 = performance.now();
    const second = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    const elapsed = performance.now() - t0;
    assert.equal(chatCalls.length, callsAfterFirst, 'cached items must not trigger another LLM call');
    assert.ok(elapsed < 100, `warm cached run must be fast, got ${elapsed}ms`);
    assert.equal(second.item.length, first.item.length);
    assert.deepEqual(second.item.map((i) => i.description), first.item.map((i) => i.description));
});

test('applyPipeline: sync budget timeout serves completed items + original fallback for unfinished items, then background fills item cache', async () => {
    const rules = normalizeRules({
        defaults: { model: 'auto/kimi-k3.2-flash', minScore: 5, syncBudgetMs: 120, concurrency: 3 },
        presets: {
            default: [
                { type: 'aiFilterScore', minScore: 5, showScoreBadge: true, prompt: SCORE_PROMPT },
                { type: 'aiTranslate' },
            ],
        },
    });
    // Items 1,2 finish in ~20ms; item 3 is slow (~380ms) in translation stage
    const chatImpl = async ({ systemPrompt, userText }) => {
        if (systemPrompt === SCORE_PROMPT) {
            await delay(15);
            return '{"score": 8, "reason": "有价值"}';
        }
        const parsed = JSON.parse(userText);
        if (parsed.title.includes('Second useful')) {
            await delay(380);
        } else {
            await delay(15);
        }
        return JSON.stringify({ title: `快译：${parsed.title}`, translation: `完整中文翻译：${parsed.text}` });
    };
    const { applyPipeline, runner, fakeRedis } = buildHarness({ rules, chatImpl });

    const t0 = performance.now();
    const first = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    const elapsed = performance.now() - t0;

    assert.ok(elapsed >= 100 && elapsed < 300, `should return near syncBudgetMs=120ms instead of waiting slow item, got ${elapsed}ms`);
    assert.equal(first.allowEmpty, true);
    assert.equal(first.item.length, 3);
    // Fast items already translated
    const item1 = first.item.find((i) => i.guid === '1');
    assert.ok(item1.title.startsWith('快译：'), 'completed item within budget must carry AI result');
    // Slow item 3 fell back to original title/body (fail-open on timeout)
    const item3 = first.item.find((i) => i.guid === '3');
    assert.equal(item3.title, 'Second useful engineering post', 'unfinished item must return original fallback during timeout');
    assert.ok(!item3.description.includes('ai-score-badge') && !item3.description.includes('ai-zh-translation'));

    // Background continues and finishes writing per-item cache
    await runner.whenIdle();
    const keysAfterBg = fakeRedis.keysByPrefix('aihub:v1:item:');
    assert.ok(keysAfterBg.length >= 6, 'background work must populate item cache for all 3 items (scores + translations)');
    assert.ok(fakeRedis.ttlSeconds(keysAfterBg[0]) > 0);

    // Next refresh: all items hit cache, no fallback originals, returns fast
    const t1 = performance.now();
    const second = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    const elapsed2 = performance.now() - t1;
    assert.equal(second.item.length, 3);
    const item3Second = second.item.find((i) => i.guid === '3');
    assert.ok(item3Second.title.startsWith('快译：'), 'second refresh must serve background-computed translation from cache');
    assert.ok(item3Second.description.startsWith('<p class="ai-score-badge">'));
    assert.ok(elapsed2 < 200, `second refresh from item cache should be fast, got ${elapsed2}ms`);
});

test('applyPipeline: process-local single-flight prevents duplicate concurrent LLM calls for same uncached items', async () => {
    let active = 0;
    const chatImpl = async ({ systemPrompt, userText }) => {
        active++;
        await delay(40);
        active--;
        if (systemPrompt === SCORE_PROMPT) {
            return '{"score": 8, "reason": "ok"}';
        }
        const parsed = JSON.parse(userText);
        return JSON.stringify({ title: `T:${parsed.title}`, translation: `译:${parsed.text}` });
    };
    // Use concurrency high enough in defaults? defaults.concurrency=3; 2 concurrent requests with 3 items each
    const { applyPipeline, runner, chatCalls } = buildHarness({ chatImpl });
    const [r1, r2] = await Promise.all([
        applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture()),
        applyPipeline(makeQueryCtx({ pipeline: 'default' }), structuredClone(makeDataFixture())),
    ]);
    await runner.whenIdle();

    // 3 items * (1 score + 1 translate) = 6 unique LLM calls total, despite 2 simultaneous requests (6 items * 2 stages)
    assert.equal(chatCalls.length, 6, `single-flight must deduplicate concurrent LLM calls, got ${chatCalls.length}`);
    assert.equal(runner.getInFlightLlmCount(), 0);
    assert.equal(r1.item.length, 3);
    assert.equal(r2.item.length, 3);
    assert.ok(r1.item.every((i) => i.title.startsWith('T:')));
    assert.ok(r2.item.every((i) => i.title.startsWith('T:')));
});

test('applyPipeline: integrates with real createLlmClient (undici fetch mock) and writes Redis item cache with 7d TTL', async () => {
    const fakeRedis = new FakeRedis();
    const logger = createLoggerSpy();
    const store = createStore({ redisClient: fakeRedis, logger });
    let fetchCalls = 0;
    const fetchImpl = async (url, init) => {
        fetchCalls++;
        assert.ok(url.endsWith('/chat/completions'));
        assert.ok(init.headers.authorization.startsWith('Bearer '));
        const body = JSON.parse(init.body);
        const userMsg = body.messages[body.messages.length - 1].content;
        const isScore = body.messages[0].content.includes('{"score"');
        const content = isScore ? (userMsg.includes('Noise promotion') ? '{"score": 2, "reason": "低价值推广"}' : '{"score": 8, "reason": "干货"}') : JSON.stringify({ title: '真实网关中文题', translation: `译文：${userMsg.slice(0, 10)}` });
        return completionResponse(content);
    };
    const llm = createLlmClient({ fetchImpl, gatewayKey: 'test-key', logger });
    const rules = defaultRules();
    const applyPipeline = createApplyPipeline({ configLoader: { getRules: () => rules }, store, llm, logger });

    const out = await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    assert.equal(out.item.length, 2);
    assert.equal(fetchCalls, 5, '3 score calls + 2 translation calls (1 item filtered) = 5 gateway calls');
    const itemKeys = fakeRedis.keysByPrefix('aihub:v1:item:');
    assert.equal(itemKeys.length, 5);
    for (const k of itemKeys) {
        assert.ok(fakeRedis.ttlSeconds(k) > 0);
    }

    // Second call uses item cache -> zero new fetch calls
    await applyPipeline(makeQueryCtx({ pipeline: 'default' }), makeDataFixture());
    assert.equal(fetchCalls, 5);
});
