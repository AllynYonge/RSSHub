import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function createLoggerSpy() {
    const errors = [];
    const warnings = [];
    const infos = [];
    return {
        errors,
        warnings,
        infos,
        error: (...args) => errors.push(args.join(' ')),
        warn: (...args) => warnings.push(args.join(' ')),
        info: (...args) => infos.push(args.join(' ')),
        debug: () => {},
    };
}

export function makeTempDir(t) {
    const dir = mkdtempSync(join(tmpdir(), 'rsshub-pipelines-test-'));
    t.after(() => {
        rmSync(dir, { recursive: true, force: true });
    });
    return dir;
}

/**
 * Minimal Redis stand-in implementing get/set (EX, NX) and Lua compare-and-del eval,
 * recording all commands for assertions (TTLs, key prefixes, no rsshub:* keys).
 */
export class FakeRedis {
    constructor(now = () => Date.now()) {
        this.now = now;
        this.data = new Map();
        this.calls = [];
        this.status = 'ready';
    }

    on() {}

    purge(key) {
        const entry = this.data.get(key);
        if (entry && entry.exp !== null && nowValue(this.now) >= entry.exp) {
            this.data.delete(key);
        }
    }

    async get(key) {
        this.calls.push(['get', key]);
        this.purge(key);
        return this.data.has(key) ? this.data.get(key).value : null;
    }

    async set(key, value, ...args) {
        this.calls.push(['set', key, value, ...args]);
        let nx = false;
        let ex = null;
        for (let i = 0; i < args.length; i++) {
            const flag = String(args[i]).toUpperCase();
            if (flag === 'NX') {
                nx = true;
            } else if (flag === 'EX') {
                ex = Number(args[++i]);
            }
        }
        this.purge(key);
        if (nx && this.data.has(key)) {
            return null;
        }
        this.data.set(key, { value: String(value), exp: ex === null ? null : this.now() + ex * 1000 });
        return 'OK';
    }

    async eval(_script, numKeys, ...args) {
        this.calls.push(['eval', numKeys, ...args]);
        const [key, token] = args;
        this.purge(key);
        const current = this.data.get(key);
        if (current && current.value === token) {
            this.data.delete(key);
            return 1;
        }
        return 0;
    }

    async quit() {
        this.status = 'end';
        return 'OK';
    }

    keysByPrefix(prefix) {
        for (const key of [...this.data.keys()]) {
            this.purge(key);
        }
        return [...this.data.keys()].filter((k) => k.startsWith(prefix));
    }

    ttlSeconds(key) {
        this.purge(key);
        const entry = this.data.get(key);
        if (!entry || entry.exp === null) {
            return -1;
        }
        return Math.ceil((entry.exp - this.now()) / 1000);
    }
}

function nowValue(fn) {
    return typeof fn === 'function' ? fn() : Date.now();
}

export function jsonResponse(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return payload;
        },
        async text() {
            return typeof payload === 'string' ? payload : JSON.stringify(payload);
        },
    };
}

export function completionResponse(content, status = 200) {
    return jsonResponse({ choices: [{ message: { content } }] }, status);
}

export function makeJsonFeed(items, extra = {}) {
    return {
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Test Source Feed',
        home_page_url: 'https://x.com/example',
        items,
        ...extra,
    };
}

export function makeFeedItem({ id = '1', title = 'English title', html = '<p>English content</p>', url, date = '2027-01-01T10:00:00.000Z', tags, authors } = {}) {
    const item = {
        id: String(id),
        url: url || `https://x.com/example/status/${id}`,
        title,
        content_html: html,
        date_published: date,
        authors: authors || [{ name: 'lauren', url: 'https://x.com/poteto', avatar: 'https://pbs.twimg.com/a.jpg' }],
    };
    if (tags) {
        item.tags = tags;
    }
    return item;
}

export function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makeDataItem({ id = '1', title = 'English title', description = '<p>English content</p>', url, pubDate = '2027-01-01T10:00:00.000Z', category, author } = {}) {
    const item = {
        guid: String(id),
        title,
        description,
    };
    if (url !== null) {
        item.link = url || `https://x.com/example/status/${id}`;
    }
    if (pubDate) {
        item.pubDate = pubDate;
    }
    if (category) {
        item.category = category;
    }
    if (author) {
        item.author = author;
    }
    return item;
}
