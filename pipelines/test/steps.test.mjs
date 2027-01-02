import assert from 'node:assert/strict';
import test from 'node:test';

import { createStore } from '../lib/store.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { createStepRegistry, runPipelineSteps } from '../lib/steps.mjs';
import { createLoggerSpy, FakeRedis, makeDataItem } from './helpers.mjs';

function setupStepContext({ chatImpl, now = () => Date.now() } = {}) {
    const fakeRedis = new FakeRedis(now);
    const logger = createLoggerSpy();
    const store = createStore({ redisClient: fakeRedis, logger, now });
    const chatCalls = [];
    const llm = {
        chat: async (params) => {
            chatCalls.push(params);
            return chatImpl(params, chatCalls.length);
        },
    };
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
    const context = {
        model: 'auto/kimi-k3.2-flash',
        defaults: { ...DEFAULTS },
        groupConfig: { concurrency: 3 },
        store,
        llm,
        logger,
        stats,
    };
    return { fakeRedis, logger, store, chatCalls, stats, context };
}

test('aiFilterScore: filters below minScore, caches only valid scores, reuses cached score when minScore changes', async () => {
    const { fakeRedis, chatCalls, context } = setupStepContext({
        chatImpl: () => '{"score": 7, "reason": "practical engineering tip"}',
    });
    const highItem = makeDataItem({ id: 'high', title: 'Rust async deep dive' });
    const stage = [{ type: 'aiFilterScore', minScore: 6 }];

    const kept = await runPipelineSteps([highItem], stage, context);
    assert.equal(kept.length, 1);
    assert.equal(chatCalls.length, 1);
    const keys = fakeRedis.keysByPrefix('aihub:v1:item:aiFilterScore:');
    assert.equal(keys.length, 1);
    assert.ok(fakeRedis.ttlSeconds(keys[0]) > 0 && fakeRedis.ttlSeconds(keys[0]) <= 604800);

    // Same score, higher threshold -> filtered out WITHOUT new LLM call (threshold not in cache key)
    const stricter = [{ type: 'aiFilterScore', minScore: 9 }];
    const dropped = await runPipelineSteps([highItem], stricter, context);
    assert.equal(dropped.length, 0);
    assert.equal(chatCalls.length, 1, 'cached score must be reused when only minScore changes');
    assert.equal(context.stats.itemCacheHits, 1);
});

test('aiFilterScore: fail-open keeps item on LLM error, non-JSON output or out-of-range score, and writes no dirty cache', async () => {
    const failureModes = [
        () => {
            throw new Error('simulated gateway outage');
        },
        () => 'Sorry, I cannot score this tweet as JSON.',
        () => '{"score": 42, "reason": "out of range"}',
        () => '{"reason": "missing score field"}',
        () => '{"score": "not-a-number"}',
        () => '{"score": null}',
    ];
    for (const [index, chatImpl] of failureModes.entries()) {
        const { fakeRedis, context } = setupStepContext({ chatImpl });
        const item = makeDataItem({ id: `fail-${index}`, title: 'Original title', description: '<p>Original body</p>' });
        const out = await runPipelineSteps([item], [{ type: 'aiFilterScore', minScore: 8 }], context);
        assert.equal(out.length, 1, `mode ${index} must fail open and keep item`);
        assert.equal(out[0].title, 'Original title');
        assert.equal(out[0].description, '<p>Original body</p>');
        assert.equal(fakeRedis.keysByPrefix('aihub:v1:item:').length, 0, `mode ${index} must not write cache on failure`);
    }
});

test('aiTranslate: outputs Chinese title & block before <hr/> and preserves complete original English HTML verbatim', async () => {
    const originalHtml = [
        '<a href="https://x.com/poteto" target="_blank">lauren</a>: Do the hard, right thing. Reject workarounds.<br><br>',
        'Push to the limits of physics. "Caching" &amp; <b>timeouts</b> matter.<br clear="both">',
        '<blockquote>Quoted insight with <a href="https://example.com/ref">link</a></blockquote>',
        '<img src="https://pbs.twimg.com/media/abc.jpg" width="150"/>',
        '<div style="clear: both"></div><hr><small>2027-01-01 10:00:00</small>',
    ].join('');
    const item = makeDataItem({ id: 'tw1', title: 'new fav grok perf prompts: caching timeouts', description: originalHtml });

    const { fakeRedis, chatCalls, context } = setupStepContext({
        chatImpl: () => JSON.stringify({
            title: '「我新发现的 Grok 性能提示词」',
            translation: '做难而正确的事，拒绝变通取巧。\n\n把物理极限推到尽头：缓存、超时与限额只是代码不够快时的拐杖。 & <注>',
        }),
    });
    const out = await runPipelineSteps([item], [{ type: 'aiTranslate' }], context);
    assert.equal(out.length, 1);
    const translated = out[0];
    assert.equal(translated.title, '我新发现的 Grok 性能提示词', 'wrapping Chinese quotes should be stripped from title');

    const desc = translated.description;
    const zhIdx = desc.indexOf('做难而正确的事');
    const hrIdx = desc.indexOf('<hr/>');
    const origTitleIdx = desc.indexOf('原文标题：');
    const imgIdx = desc.indexOf('<img src="https://pbs.twimg.com/media/abc.jpg"');
    assert.ok(zhIdx > -1 && hrIdx > zhIdx, 'Chinese block must appear before <hr/>');
    assert.ok(origTitleIdx > hrIdx, 'original title appears in original section after <hr/>');
    assert.ok(imgIdx > hrIdx, 'original images remain after <hr/>');
    assert.ok(desc.includes('原文标题：</strong>'));
    assert.ok(desc.includes(item.title), 'original English title preserved in body');
    assert.ok(desc.endsWith(originalHtml), 'original English HTML must be appended byte-for-byte verbatim at end');

    // Escaping in Chinese block: raw "<注>" must not break HTML, escaped &amp; / &lt; used
    const zhBlock = desc.slice(0, hrIdx);
    assert.ok(zhBlock.includes('&amp; &lt;注&gt;'));
    assert.ok(!zhBlock.includes('<注>'));

    // Second run: cached translation used without another LLM call, and keepOriginalTitle overrides locally
    const outCached = await runPipelineSteps([item], [{ type: 'aiTranslate', keepOriginalTitle: true }], context);
    assert.equal(chatCalls.length, 1, 'translate should hit item cache on second run');
    assert.equal(outCached[0].title, item.title, 'keepOriginalTitle=true keeps English title');
    assert.ok(outCached[0].description.includes('做难而正确的事'));
    const tKeys = fakeRedis.keysByPrefix('aihub:v1:item:aiTranslate:');
    assert.equal(tKeys.length, 1);
});

test('aiTranslate: skips Chinese-dominant items and fails open without dirty cache on translation error', async () => {
    const { chatCalls, context, fakeRedis } = setupStepContext({
        chatImpl: () => {
            throw new Error('translate timeout');
        },
    });
    const chineseItem = makeDataItem({
        id: 'zh1',
        title: '今天发布了全新的模型与编程工具',
        description: '<p>今天发布了全新的模型与编程工具，支持代码审查和自动测试，非常实用。</p>',
    });
    const zhOut = await runPipelineSteps([chineseItem], [{ type: 'aiTranslate' }], context);
    assert.equal(zhOut[0], chineseItem, 'Chinese-dominant item should skip LLM unchanged');
    assert.equal(chatCalls.length, 0);

    const enItem = makeDataItem({ id: 'en1', title: 'Original English title', description: '<p>Original English body with details</p>' });
    const enOut = await runPipelineSteps([enItem], [{ type: 'aiTranslate' }], context);
    assert.equal(enOut.length, 1);
    assert.equal(enOut[0].title, enItem.title);
    assert.equal(enOut[0].description, enItem.description, 'failed translation must return exact original description');
    assert.equal(chatCalls.length, 1);
    assert.equal(fakeRedis.keysByPrefix('aihub:v1:item:aiTranslate:').length, 0, 'failed translation must not be cached');
});

test('pipeline registry: supports custom pluggable steps, undefined=keep, null=drop, errors fail-open', async () => {
    const { context } = setupStepContext({ chatImpl: () => '' });
    const registry = createStepRegistry();
    registry.set('markTag', async (item, cfg) => ({ ...item, category: [...(item.category || []), cfg.tag] }));
    registry.set('dropEven', async (item) => (Number(item.guid) % 2 === 0 ? null : undefined));
    registry.set('brokenStep', async () => {
        throw new Error('custom step exploded');
    });

    const items = [
        makeDataItem({ id: '1', title: 'one' }),
        makeDataItem({ id: '2', title: 'two' }),
        makeDataItem({ id: '3', title: 'three' }),
    ];
    const out = await runPipelineSteps(
        items,
        [
            { type: 'markTag', tag: 'custom' },
            { type: 'dropEven' },
            { type: 'brokenStep' },
            { type: 'nonExistentStep' },
        ],
        context,
        registry
    );
    assert.deepEqual(out.map((i) => i.guid), ['1', '3']);
    assert.deepEqual(out[0].category, ['custom']);
    assert.ok(context.logger.warnings.some((w) => w.includes('unknown pipeline step type')));
});

test('aiTranslate improvement 1: strips trailing <hr><small>timestamp</small> and trailing ISO line from LLM input, keeps original HTML verbatim', async () => {
    const originalHtml = [
        '<a href="https://x.com/poteto">lauren</a>: new fav grok 5 perf prompts:<br><br>',
        'Do the hard, right thing. Reject workarounds and fix root causes.',
        '<br clear="both"><div style="clear: both"></div><hr><small>2027-01-01T23:33:24Z</small>',
    ].join('');
    const item = makeDataItem({ id: 'ts1', title: 'grok perf prompts', description: originalHtml });
    const { chatCalls, context } = setupStepContext({
        // Simulate an LLM that STILL emits a trailing timestamp despite instructions: defense-in-depth must strip it
        chatImpl: () => JSON.stringify({ title: 'Grok 性能提示词', translation: '做难而正确的事，拒绝变通取巧，从根本上解决问题。\n\n2027-01-01T23:33:24Z' }),
    });

    const out = await runPipelineSteps([item], [{ type: 'aiTranslate' }], context);
    assert.equal(out.length, 1);
    const sentInput = JSON.parse(chatCalls[0].userText);
    assert.ok(sentInput.text.includes('Do the hard, right thing.'));
    assert.ok(!sentInput.text.includes('2027-01-01'), 'timestamp must not be sent to translation LLM');

    const desc = out[0].description;
    const zhBlock = desc.slice(desc.indexOf('<div class="ai-zh-translation">'), desc.indexOf('<hr/>'));
    assert.ok(zhBlock.includes('做难而正确的事'));
    assert.ok(!zhBlock.includes('2027-01-01'), 'Chinese block must not end with duplicate timestamp');
    assert.ok(!zhBlock.includes('<small>'), 'Chinese block must not contain <small> timestamp');
    assert.ok(desc.endsWith(originalHtml), 'original HTML (including <small> timestamp) must remain verbatim');
    assert.ok(desc.slice(desc.indexOf('<hr/>')).includes('<hr><small>2027-01-01T23:33:24Z</small>'));

    // Standalone trailing ISO line inside <p> without <small> is also stripped from input; non-timestamp footnote is kept
    const item2 = makeDataItem({
        id: 'ts2',
        title: 'Another post',
        description: '<p>Useful body content here</p><p>2027-01-02 08:15:30</p>',
    });
    chatCalls.length = 0;
    await runPipelineSteps([item2], [{ type: 'aiTranslate' }], context);
    assert.ok(!JSON.parse(chatCalls[0].userText).text.includes('2027-01-02'));

    const item3 = makeDataItem({
        id: 'ts3',
        title: 'Footnote post',
        description: '<p>Useful body content here</p><hr><small>via @friend</small>',
    });
    chatCalls.length = 0;
    await runPipelineSteps([item3], [{ type: 'aiTranslate' }], context);
    assert.ok(JSON.parse(chatCalls[0].userText).text.includes('via @friend'), 'non-timestamp small footnote must NOT be stripped');
});

test('showScoreBadge improvement 2: works alone with aiFilterScore (default off, HTML-escaped, no temp item props)', async () => {
    const { context } = setupStepContext({
        chatImpl: () => JSON.stringify({ score: 8, reason: '包含<重点> & "实测"细节' }),
    });
    const item = makeDataItem({ id: 'sb1', title: 'Score badge alone', description: '<p>Original body</p>' });
    const originalKeys = Object.keys(item).sort();

    // Default false (omitted): no badge
    const defaultOut = await runPipelineSteps([item], [{ type: 'aiFilterScore', minScore: 5 }], context);
    assert.equal(defaultOut[0].description, '<p>Original body</p>');
    assert.ok(!defaultOut[0].description.includes('ai-score-badge'));

    // Explicit true without aiTranslate
    const out = await runPipelineSteps([item], [{ type: 'aiFilterScore', minScore: 5, showScoreBadge: true }], context);
    assert.equal(out.length, 1);
    assert.equal(
        out[0].description,
        '<p class="ai-score-badge"><strong>AI 评分 8/10</strong>：包含&lt;重点&gt; &amp; &quot;实测&quot;细节</p><p>Original body</p>'
    );
    assert.ok(!out[0].description.includes('<重点>'), 'raw HTML in reason must be escaped');
    assert.deepEqual(Object.keys(out[0]).sort(), originalKeys, 'DataItem must not gain internal temporary properties');

    // Missing reason -> only score, no dangling colon
    const { context: noReasonCtx } = setupStepContext({ chatImpl: () => '{"score": 7}' });
    const noReasonOut = await runPipelineSteps([item], [{ type: 'aiFilterScore', minScore: 5, showScoreBadge: true }], noReasonCtx);
    assert.equal(noReasonOut[0].description, '<p class="ai-score-badge"><strong>AI 评分 7/10</strong></p><p>Original body</p>');
});

test('showScoreBadge improvement 2: with aiTranslate renders badge -> translation -> <hr/> -> original HTML, never feeding badge to LLM', async () => {
    const originalHtml = '<p>English body with <a href="https://example.com">link</a></p><hr><small>2027-01-01T23:33:24Z</small>';
    const item = makeDataItem({ id: 'sb2', title: 'English title', description: originalHtml });
    const { chatCalls, context } = setupStepContext({
        chatImpl: ({ systemPrompt }) => {
            if (systemPrompt.includes('{"score"')) {
                return '{"score": 9, "reason": "深入浅出，值得精读"}';
            }
            return '{"title": "干净的中文标题", "translation": "这是自然流畅的中文译文。"}';
        },
    });

    const out = await runPipelineSteps(
        [item],
        [
            { type: 'aiFilterScore', minScore: 6, showScoreBadge: true },
            { type: 'aiTranslate' },
        ],
        context
    );
    assert.equal(out.length, 1);
    const desc = out[0].description;

    // Translate LLM must never see score badge or score text
    const translateCalls = chatCalls.filter((c) => c.userText.startsWith('{'));
    assert.equal(translateCalls.length, 1);
    assert.ok(!translateCalls[0].userText.includes('AI 评分'));
    assert.ok(!translateCalls[0].userText.includes('ai-score-badge'));
    assert.ok(!translateCalls[0].userText.includes('深入浅出'));

    // Exact ordering: ai-score-badge -> ai-zh-translation -> <hr/> -> original title + full English HTML
    assert.ok(desc.startsWith('<p class="ai-score-badge">'));
    const badgeIdx = desc.indexOf('ai-score-badge');
    const zhIdx = desc.indexOf('ai-zh-translation');
    const hrIdx = desc.indexOf('<hr/>');
    const origTitleIdx = desc.indexOf('ai-original-title');
    assert.ok(0 <= badgeIdx && badgeIdx < zhIdx && zhIdx < hrIdx && hrIdx < origTitleIdx);
    assert.ok(desc.endsWith(originalHtml), 'full English HTML with its own timestamp stays verbatim below <hr/>');
    assert.ok(desc.slice(hrIdx).includes('<small>2027-01-01T23:33:24Z</small>'));
});

test('showScoreBadge alignment: badges stay matched to their own items when earlier items are filtered out or fail-open', async () => {
    const items = [
        makeDataItem({ id: '1', title: 'Low score item', description: '<p>low</p>' }),
        makeDataItem({ id: '2', title: 'High score item', description: '<p>good</p>' }),
        makeDataItem({ id: '3', title: 'Fail open item', description: '<p>boom</p>' }),
        makeDataItem({ id: '4', title: 'Top score item', description: '<p>great</p>' }),
    ];
    const { context } = setupStepContext({
        chatImpl: ({ userText }) => {
            if (userText.includes('Low score item')) {
                return '{"score": 2, "reason": "低分过滤"}';
            }
            if (userText.includes('Fail open item')) {
                throw new Error('gateway glitch for this item');
            }
            if (userText.includes('High score item')) {
                return '{"score": 7, "reason": "七分理由"}';
            }
            return '{"score": 10, "reason": "十分理由"}';
        },
    });
    const out = await runPipelineSteps([...items], [{ type: 'aiFilterScore', minScore: 5, showScoreBadge: true }], context);
    assert.deepEqual(out.map((i) => i.guid), ['2', '3', '4']);
    assert.ok(out[0].description.startsWith('<p class="ai-score-badge"><strong>AI 评分 7/10</strong>：七分理由</p>'));
    assert.ok(!out[1].description.includes('ai-score-badge'), 'fail-open item has no score so no badge');
    assert.ok(out[2].description.startsWith('<p class="ai-score-badge"><strong>AI 评分 10/10</strong>：十分理由</p>'));
});
