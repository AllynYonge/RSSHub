import { escapeHtml, extractJsonObject, htmlToText, isMostlyChinese, mapLimit, safeErrorMessage, stripTrailingTimestampHtml, stripTrailingTimestampText, textToParagraphsHtml } from './utils.mjs';

export const DEFAULT_SCORE_PROMPT = [
    'You are a content curator for a senior software engineer interested in AI coding tools, LLMs, developer productivity, and software craftsmanship.',
    'Score the post from 1 to 10 for how valuable it is to that reader (9-10: major insight/release or deep engineering detail; 7-8: solid practical takeaway; 5-6: mildly interesting; 1-4: low-effort noise, pure promotion, or off-topic).',
    'Return ONLY a JSON object: {"score": <number from 1 to 10>, "reason": "<one short sentence in Chinese>"}',
].join('\n');

export const DEFAULT_TRANSLATE_PROMPT = [
    'You are a professional English-to-Simplified-Chinese translator for technology tweets and blog posts.',
    'The user message is a JSON object {"title": "...", "text": "..."}. Translate both title and text into natural, fluent Simplified Chinese.',
    'Keep well-known product names, model names, code identifiers and @handles in their standard form (e.g. Grok, Kimi, TypeScript, @poteto). Keep paragraph breaks from text.',
    'Do NOT include or repeat trailing publication timestamps, date/time footers or separator metadata in the translation; timestamps are displayed separately in the original post.',
    'Return ONLY a JSON object: {"title": "<Simplified Chinese title>", "translation": "<Simplified Chinese translation of text>"}',
].join('\n');

function cleanTranslatedTitle(value) {
    let title = String(value || '').trim();
    // Remove a single pair of wrapping quotes often added by LLMs (no length truncation)
    const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']];
    for (const [open, close] of pairs) {
        if (title.length > 2 && title.startsWith(open) && title.endsWith(close)) {
            title = title.slice(open.length, title.length - close.length).trim();
            break;
        }
    }
    return title.replaceAll(/\s+/g, ' ');
}

function isValidScoreResult(cached) {
    return cached && typeof cached.score === 'number' && Number.isFinite(cached.score) && cached.score >= 1 && cached.score <= 10;
}

async function aiFilterScore(item, stepConfig, context) {
    const prompt = typeof stepConfig.prompt === 'string' && stepConfig.prompt.trim() ? stepConfig.prompt : DEFAULT_SCORE_PROMPT;
    const minScore = typeof stepConfig.minScore === 'number' ? stepConfig.minScore : context.defaults.minScore;
    const model = context.model;
    const bodyText = htmlToText(item.description || '');
    const userText = `${item.title ? `${item.title}\n\n` : ''}${bodyText || item.title || ''}`.slice(0, stepConfig.maxInputChars || 6000).trim();
    if (!userText) {
        return item;
    }

    const hash = context.store.hashInput(model, prompt, userText);
    let score;
    let reason = '';
    const cached = await context.store.getItem('aiFilterScore', hash);
    if (isValidScoreResult(cached)) {
        context.stats.itemCacheHits++;
        score = cached.score;
        reason = typeof cached.reason === 'string' ? cached.reason : '';
    } else {
        try {
            const content = await context.llm.chat({
                model,
                systemPrompt: prompt,
                userText,
                timeoutMs: stepConfig.timeoutMs || context.defaults.requestTimeoutMs,
                maxTokens: stepConfig.maxTokens || 1024,
                temperature: stepConfig.temperature ?? context.defaults.temperature,
                reasoningEffort: stepConfig.reasoningEffort !== undefined ? stepConfig.reasoningEffort : context.defaults.reasoningEffort,
                jsonObject: stepConfig.jsonObject !== undefined ? stepConfig.jsonObject : context.defaults.jsonObject !== false,
                signal: context.signal,
            });
            context.stats.llmCalls++;
            const parsed = extractJsonObject(content);
            const parsedScore = parsed && typeof parsed.score !== 'boolean' ? Number(parsed.score) : Number.NaN;
            if (!Number.isFinite(parsedScore) || parsedScore < 1 || parsedScore > 10) {
                throw new Error('aiFilterScore: score missing or out of 1-10 range');
            }
            score = parsedScore;
            reason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 200) : '';
            // Cache ONLY validated scores; failures/parse errors are never written to cache.
            await context.store.setItem('aiFilterScore', hash, { score, reason });
        } catch (error) {
            context.stats.filterErrors++;
            // Fail-open: keep original item untouched when scoring fails.
            if (error?.code !== 'aborted' && !context.signal?.aborted) {
                context.logger.warn(`[pipeline] aiFilterScore fail-open keep: ${safeErrorMessage(error)}`);
            }
            return item;
        }
    }

    if (score < minScore) {
        context.stats.filtered++;
        return null;
    }
    // Record score metadata on the per-run side channel (never on item) so later steps and badge placement never see it in HTML.
    context.recordBadge?.({ score, reason, show: stepConfig.showScoreBadge === true });
    return item;
}

async function aiTranslate(item, stepConfig, context) {
    const prompt = typeof stepConfig.prompt === 'string' && stepConfig.prompt.trim() ? stepConfig.prompt : DEFAULT_TRANSLATE_PROMPT;
    const originalHtml = typeof item.description === 'string' ? item.description : '';
    // Strip trailing timestamp footer only from translation input; originalHtml stays verbatim for output below <hr/>.
    const bodyText = stripTrailingTimestampText(htmlToText(stripTrailingTimestampHtml(originalHtml)));
    const threshold = stepConfig.chineseRatioThreshold ?? context.defaults.chineseRatioThreshold;

    if (stepConfig.skipChinese !== false && isMostlyChinese(`${item.title || ''}\n${bodyText}`, threshold)) {
        context.stats.translateSkipped++;
        return item;
    }

    const model = context.model;
    const inputText = (bodyText || item.title || '').slice(0, stepConfig.maxInputChars || 8000);
    if (!inputText.trim()) {
        return item;
    }
    const userText = JSON.stringify({ title: item.title || '', text: inputText });
    const hash = context.store.hashInput(model, prompt, userText);

    let titleZh = '';
    let textZh = '';
    const cached = await context.store.getItem('aiTranslate', hash);
    if (cached && typeof cached.textZh === 'string' && cached.textZh.trim()) {
        context.stats.itemCacheHits++;
        titleZh = typeof cached.titleZh === 'string' ? cached.titleZh : '';
        textZh = stripTrailingTimestampText(cached.textZh);
    } else {
        try {
            const content = await context.llm.chat({
                model,
                systemPrompt: prompt,
                userText,
                timeoutMs: stepConfig.timeoutMs || context.defaults.requestTimeoutMs,
                maxTokens: stepConfig.maxTokens || 2500,
                temperature: stepConfig.temperature ?? context.defaults.temperature,
                reasoningEffort: stepConfig.reasoningEffort !== undefined ? stepConfig.reasoningEffort : context.defaults.reasoningEffort,
                jsonObject: stepConfig.jsonObject !== undefined ? stepConfig.jsonObject : context.defaults.jsonObject !== false,
                signal: context.signal,
            });
            context.stats.llmCalls++;
            const parsed = extractJsonObject(content);
            const candidateText = typeof parsed?.translation === 'string' ? parsed.translation.trim() : (typeof parsed?.text === 'string' ? parsed.text.trim() : '');
            if (!candidateText) {
                throw new Error('aiTranslate: translation field missing or empty');
            }
            textZh = stripTrailingTimestampText(candidateText);
            if (!textZh) {
                throw new Error('aiTranslate: translation became empty after removing trailing timestamp');
            }
            titleZh = cleanTranslatedTitle(parsed?.title);
            // Cache ONLY successful translations; failures are never cached.
            await context.store.setItem('aiTranslate', hash, { titleZh, textZh });
        } catch (error) {
            context.stats.translateErrors++;
            if (error?.code !== 'aborted' && !context.signal?.aborted) {
                context.logger.warn(`[pipeline] aiTranslate fail-open original: ${safeErrorMessage(error)}`);
            }
            return item;
        }
    }

    context.stats.translated++;
    const keepOriginalTitle = stepConfig.keepOriginalTitle ?? context.groupConfig?.keepOriginalTitle ?? false;
    const nextTitle = !keepOriginalTitle && titleZh ? titleZh : item.title;

    const chineseBlock = `<div class="ai-zh-translation">${textToParagraphsHtml(textZh)}</div>`;
    const includeOriginalTitle = stepConfig.includeOriginalTitleInDescription ?? context.groupConfig?.includeOriginalTitleInDescription ?? true;
    const originalTitleBlock = includeOriginalTitle && item.title ? `<p class="ai-original-title"><strong>原文标题：</strong>${escapeHtml(item.title)}</p>` : '';
    // Full, untouched original HTML is appended verbatim after <hr/> (keeps images, links, quotes, timestamps).
    const nextDescription = `${chineseBlock}<hr/>${originalTitleBlock}${originalHtml}`;

    return {
        ...item,
        title: nextTitle,
        description: nextDescription,
    };
}

export function createStepRegistry() {
    const registry = new Map();
    registry.set('aiFilterScore', aiFilterScore);
    registry.set('aiTranslate', aiTranslate);
    return registry;
}

/**
 * Execute pipeline steps in configured order. Stages are sequential by design, while items within
 * a stage run concurrently via mapLimit. null drops an item; undefined or thrown error fails open (keeps item).
 */
export function renderScoreBadge(badge) {
    const scoreText = Number.isInteger(badge.score) ? String(badge.score) : String(Math.round(badge.score * 10) / 10);
    const reasonText = typeof badge.reason === 'string' ? badge.reason.trim() : '';
    return `<p class="ai-score-badge"><strong>AI 评分 ${escapeHtml(scoreText)}/10</strong>${reasonText ? `：${escapeHtml(reasonText)}` : ''}</p>`;
}

export async function runPipelineSteps(items, pipelineConfig, baseContext, registry = createStepRegistry()) {
    let current = Array.isArray(items) ? items.slice() : [];
    // Side-channel score badges kept aligned by item index across stages; never stored on DataItem.
    let badges = new Array(current.length).fill(null);
    const concurrency = baseContext.groupConfig?.concurrency || baseContext.defaults?.concurrency || 3;
    const stages = (pipelineConfig || []).filter((stage) => stage && stage.enabled !== false);

    for (const stepConfig of stages) {
        const handler = registry.get(stepConfig.type);
        if (typeof handler !== 'function') {
            baseContext.logger.warn(`[pipeline] unknown pipeline step type "${stepConfig.type}" skipped`);
            continue;
        }
        const context = { ...baseContext, stepType: stepConfig.type };
        const nextBadges = badges.slice();
        // eslint-disable-next-line no-await-in-loop -- pipeline stages intentionally execute in sequence
        const results = await mapLimit(
            current,
            concurrency,
            async (item, index) => {
                const itemContext = {
                    ...context,
                    recordBadge: (badge) => {
                        nextBadges[index] = badge;
                    },
                };
                try {
                    const out = await handler(item, stepConfig, itemContext);
                    if (out === null) {
                        return null;
                    }
                    return out && typeof out === 'object' ? out : item;
                } catch (error) {
                    context.stats.stepErrors = (context.stats.stepErrors || 0) + 1;
                    context.logger.warn(`[pipeline] step ${stepConfig.type} error, failing open: ${safeErrorMessage(error)}`);
                    return item;
                }
            },
            { signal: context.signal }
        );
        const kept = [];
        const keptBadges = [];
        for (let i = 0; i < results.length; i++) {
            const out = results[i];
            if (out !== null && out !== undefined) {
                kept.push(out);
                keptBadges.push(nextBadges[i] ?? null);
            }
        }
        current = kept;
        badges = keptBadges;
    }

    // Render badges once at the end: always on top, never sent to aiTranslate, never below <hr/>.
    return current.map((item, index) => {
        const badge = badges[index];
        if (!badge || badge.show !== true || typeof badge.score !== 'number' || !Number.isFinite(badge.score)) {
            return item;
        }
        const originalDescription = typeof item.description === 'string' ? item.description : '';
        return {
            ...item,
            description: `${renderScoreBadge(badge)}${originalDescription}`,
        };
    });
}
