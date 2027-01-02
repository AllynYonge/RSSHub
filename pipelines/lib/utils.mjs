import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

let cachedUndiciFetch;

/**
 * Resolve undici's fetch directly (bypassing RSSHub's rate-limited global fetch wrapper and ofetch retries).
 * Inside the container it resolves from /app/package.json; on a dev host it falls back to local node_modules.
 */
export function resolveUndiciFetch(overrideFetch) {
    if (overrideFetch) {
        return overrideFetch;
    }
    if (cachedUndiciFetch) {
        return cachedUndiciFetch;
    }
    for (const base of ['/app/package.json', import.meta.url]) {
        try {
            const undici = createRequire(base)('undici');
            if (undici && typeof undici.fetch === 'function') {
                cachedUndiciFetch = undici.fetch;
                return cachedUndiciFetch;
            }
        } catch {
            // Try next resolution base
        }
    }
    cachedUndiciFetch = globalThis.fetch;
    return cachedUndiciFetch;
}

/**
 * Load a CommonJS dependency from the container's /app/node_modules first, then local node_modules.
 */
export function resolveNodeModule(name) {
    for (const base of ['/app/package.json', import.meta.url]) {
        try {
            return createRequire(base)(name);
        } catch {
            // Try next resolution base
        }
    }
    throw new Error(`Cannot resolve required module "${name}" from /app/package.json or local node_modules`);
}

export function sha256(input) {
    return createHash('sha256').update(String(input)).digest('hex');
}

export function deepClone(value) {
    return structuredClone(value);
}

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function makeAbortError(message = 'Operation aborted') {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

export function combineSignals(signals) {
    const list = signals.filter(Boolean);
    if (list.length === 0) {
        return undefined;
    }
    if (list.length === 1) {
        return list[0];
    }
    return AbortSignal.any(list);
}

export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason || makeAbortError());
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason || makeAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Run async mapper over items with bounded concurrency while preserving result order.
 * Workers stop pulling new work once an optional signal aborts (passing through original item via onAbortItem).
 */
export async function mapLimit(items, limit, mapper, { signal, onAborted } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) {
        return [];
    }
    const results = new Array(list.length);
    let nextIndex = 0;
    const workerCount = Math.max(1, Math.min(Math.floor(Number(limit)) || 1, list.length));
    const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < list.length) {
            const index = nextIndex++;
            if (signal?.aborted) {
                results[index] = onAborted ? onAborted(list[index], index) : list[index];
                continue;
            }
            results[index] = await mapper(list[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    copy: '©',
    reg: '®',
    trade: '™',
};

export function decodeHtmlEntities(text) {
    if (typeof text !== 'string' || !text.includes('&')) {
        return text || '';
    }
    return text.replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
        if (entity[0] === '#') {
            const hex = entity[1]?.toLowerCase() === 'x';
            const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
            if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
                return whole;
            }
            try {
                return String.fromCodePoint(code);
            } catch {
                return whole;
            }
        }
        return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
    });
}

export function escapeHtml(text) {
    return String(text ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function removeTagBlocks(input, pattern) {
    let current = input;
    for (let i = 0; i < 10; i++) {
        const next = current.replace(pattern, '');
        if (next === current) {
            break;
        }
        current = next;
    }
    return current;
}

/**
 * Convert HTML into clean plain text for LLM prompts (never used to replace stored original HTML).
 */
export function htmlToText(html) {
    if (typeof html !== 'string' || !html) {
        return '';
    }
    let text = removeTagBlocks(html, /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi);
    text = text
        .replaceAll(/<img\b[^>]*?alt="([^"]*)"[^>]*>/gi, (_m, alt) => (alt ? ` [${alt}] ` : ' '))
        .replaceAll(/<img\b[^>]*>/gi, ' ')
        .replaceAll(/<br\s*\/?>/gi, '\n')
        .replaceAll(/<hr\s*\/?>/gi, '\n')
        .replaceAll(/<(p|div|section|article|blockquote|li|h[1-6]|pre|tr)\b[^>]*>/gi, '\n')
        .replaceAll(/<\/(p|div|section|article|blockquote|li|h[1-6]|pre|tr|ul|ol|table)\s*>/gi, '\n');
    text = text.replaceAll(/<[^>]+>/g, '');
    text = decodeHtmlEntities(text);
    return text
        .replaceAll(/\r\n?/g, '\n')
        .replaceAll(/[ \t\f\v\u00a0]+/g, ' ')
        .replaceAll(/ *\n */g, '\n')
        .replaceAll(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Extract the first valid JSON object from an LLM response (handles markdown fences or surrounding prose).
 */
export function extractJsonObject(text) {
    if (typeof text !== 'string' || !text.trim()) {
        return null;
    }
    const candidates = [];
    const trimmed = text.trim();
    candidates.push(trimmed);
    const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenceMatch) {
        candidates.push(fenceMatch[1].trim());
    }
    const firstBrace = trimmed.indexOf('{');
    if (firstBrace !== -1) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = firstBrace; i < trimmed.length; i++) {
            const ch = trimmed[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    candidates.push(trimmed.slice(firstBrace, i + 1));
                    break;
                }
            }
        }
    }
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (isPlainObject(parsed)) {
                return parsed;
            }
        } catch {
            // Try next candidate
        }
    }
    return null;
}

/**
 * Whether text is predominantly Chinese (CJK share of CJK+Latin letters after removing URLs).
 */
export function isMostlyChinese(text, threshold = 0.35) {
    const cleaned = String(text || '').replaceAll(/https?:\/\/\S+/gi, '');
    const cjkMatches = cleaned.match(/[㐀-鿿豈-﫿]/g) || [];
    const latinMatches = cleaned.match(/[a-zA-Z]/g) || [];
    const cjk = cjkMatches.length;
    if (cjk < 4) {
        return false;
    }
    const denominator = cjk + latinMatches.length;
    return denominator > 0 && cjk / denominator >= threshold;
}

/**
 * Convert translated plain text into safe HTML paragraphs (escapes & < > so markup cannot break).
 */
export function textToParagraphsHtml(text) {
    const normalized = String(text || '')
        .replaceAll(/\r\n?/g, '\n')
        .trim();
    if (!normalized) {
        return '';
    }
    return normalized
        .split(/\n{2,}/)
        .map((block) => `<p>${escapeHtml(block.trim()).replaceAll('\n', '<br/>')}</p>`)
        .join('');
}

export function textToHtml(text) {
    return textToParagraphsHtml(text) || `<p>${escapeHtml(text)}</p>`;
}

export const TIMESTAMP_LINE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*(?:Z|UTC|[+-]\d{2}:?\d{2}))?)?$/i;

/**
 * Strip trailing RSSHub "<hr><small>...timestamp...</small>" blocks from an HTML copy used ONLY
 * as translation input. Non-timestamp footnotes and original HTML strings are never modified.
 */
export function stripTrailingTimestampHtml(html) {
    let current = typeof html === 'string' ? html : '';
    for (let i = 0; i < 5; i++) {
        const right = current.replace(/\s+$/u, '');
        const match = right.match(/^(.*?)(?:<p\b[^>]*>)?\s*<small\b[^>]*>([\s\S]*?)<\/small>\s*(?:<\/p>)?$/i);
        if (!match) {
            break;
        }
        const innerText = htmlToText(match[2]).trim();
        if (!TIMESTAMP_LINE_RE.test(innerText)) {
            break;
        }
        let prefix = match[1].replace(/\s+$/u, '');
        // Remove adjacent separator tags that only belong to the stripped timestamp footer
        for (let j = 0; j < 4; j++) {
            const next = prefix.replace(/(?:<br\s*\/?>|<hr\s*\/?>)\s*$/i, '').replace(/\s+$/u, '');
            if (next === prefix) {
                break;
            }
            prefix = next;
        }
        current = prefix;
    }
    return current;
}

/**
 * Drop trailing standalone timestamp-only lines (ISO-8601 / datetime) from plain text.
 */
export function stripTrailingTimestampText(text) {
    const original = String(text || '').trim();
    const lines = String(text || '').replaceAll(/\r\n?/g, '\n').split('\n');
    let removed = false;
    while (lines.length > 0) {
        const last = lines[lines.length - 1].trim();
        if (last === '' || TIMESTAMP_LINE_RE.test(last)) {
            if (last !== '') {
                removed = true;
            }
            lines.pop();
            continue;
        }
        break;
    }
    return removed ? lines.join('\n').trim() : original;
}

export function toTimestamp(value) {
    if (value === undefined || value === null || value === '') {
        return 0;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : 0;
    }
    const ms = Date.parse(String(value));
    return Number.isNaN(ms) ? 0 : ms;
}

export function safeErrorMessage(error) {
    if (!error) {
        return 'unknown error';
    }
    const name = error.name || 'Error';
    const message = String(error.message || error).replaceAll(/\s+/g, ' ').slice(0, 200);
    return `${name}: ${message}`;
}

export function newToken() {
    return randomUUID();
}
