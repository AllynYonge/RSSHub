import { newToken, resolveNodeModule, sha256 } from './utils.mjs';

export const KEY_PREFIX = 'aihub:v1:';
export const ITEM_TTL_SECONDS = 604800; // 7 days
export const SOURCE_TTL_SECONDS = 21600; // 6 hours
export const SNAPSHOT_TTL_SECONDS = 86400; // 24 hours (physical TTL)
export const LOCK_TTL_SECONDS = 60; // 60 seconds

export const itemCacheKey = (step, hash) => `${KEY_PREFIX}item:${step}:${hash}`;
export const sourceCacheKey = (urlHash) => `${KEY_PREFIX}src:${urlHash}`;
export const snapshotKey = (group) => `${KEY_PREFIX}group:${group}:snapshot`;
export const lockKey = (group) => `${KEY_PREFIX}group:${group}:lock`;

const RELEASE_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/**
 * Dedicated Redis store for pipelines. Never touches rsshub:* keys or locks.
 * Every Redis write sets EX TTL (safe for noeviction Redis). Falls back to bounded in-memory
 * Maps (with matching expirations) if Redis is unreachable, so feeds never hang or crash.
 */
export function createStore(options = {}) {
    const logger = options.logger || console;
    const now = options.now || (() => Date.now());
    const redisUrl = options.redisUrl ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/';
    const opTimeoutMs = options.opTimeoutMs ?? 1000;
    const hasInjectedClient = Object.hasOwn(options, 'redisClient');

    let client = hasInjectedClient ? options.redisClient : undefined;
    let connectingPromise = null;
    let lastRedisErrorLogAt = 0;

    const memItems = new Map(); // key -> { value, exp }
    const memSources = new Map(); // key -> { value, exp }
    const memSnapshots = new Map(); // key -> { value, exp }
    const memLocks = new Map(); // key -> { token, exp }

    function logRedisIssue(message) {
        const t = now();
        if (t - lastRedisErrorLogAt > 15000) {
            lastRedisErrorLogAt = t;
            logger.warn(`[pipeline] redis fallback active: ${message}`);
        }
    }

    function getClient() {
        if (client !== undefined) {
            return client;
        }
        try {
            const RedisModule = options.redisModule || resolveNodeModule('ioredis');
            const Redis = RedisModule.default || RedisModule.Redis || RedisModule;
            const instance = new Redis(redisUrl, {
                lazyConnect: true,
                enableOfflineQueue: false,
                maxRetriesPerRequest: 1,
                connectTimeout: 2000,
                retryStrategy: (times) => Math.min(times * 500, 3000),
            });
            instance.on?.('error', (err) => {
                logRedisIssue(`client error ${err?.code || err?.message || 'unknown'}`);
            });
            client = instance;
            return client;
        } catch (err) {
            logRedisIssue(`init failed: ${err?.message || err}`);
            client = null;
            return null;
        }
    }

    function withTimeout(promise, ms = opTimeoutMs) {
        if (!ms || ms <= 0) {
            return promise;
        }
        let timer;
        return Promise.race([
            promise,
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`redis op timed out after ${ms}ms`)), ms);
                timer.unref?.();
            }),
        ]).finally(() => clearTimeout(timer));
    }

    async function ensureReady(redis, readyTimeoutMs) {
        if (typeof redis.status !== 'string' || redis.status === 'ready') {
            return;
        }
        if ((redis.status === 'wait' || redis.status === 'end' || redis.status === 'close') && typeof redis.connect === 'function') {
            if (!connectingPromise) {
                connectingPromise = Promise.resolve(redis.connect()).catch(() => null).finally(() => {
                    connectingPromise = null;
                });
            }
            void connectingPromise;
        }
        if (redis.status === 'ready' || typeof redis.once !== 'function') {
            return;
        }
        await withTimeout(
            new Promise((resolve, reject) => {
                const cleanup = () => {
                    redis.off?.('ready', onReady);
                    redis.off?.('end', onEnd);
                    redis.off?.('error', onError);
                };
                const onReady = () => {
                    cleanup();
                    resolve();
                };
                const onEnd = () => {
                    cleanup();
                    reject(new Error('redis connection ended before ready'));
                };
                const onError = (err) => {
                    // Keep waiting on transient error until ready/timeout (ioredis emits error before close)
                    if (redis.status === 'end') {
                        cleanup();
                        reject(err instanceof Error ? err : new Error(String(err)));
                    }
                };
                redis.once('ready', onReady);
                redis.once('end', onEnd);
                redis.on?.('error', onError);
                if (redis.status === 'ready') {
                    cleanup();
                    resolve();
                }
            }),
            readyTimeoutMs
        );
    }

    async function runRedis(fn, { ms = opTimeoutMs } = {}) {
        const redis = getClient();
        if (!redis) {
            throw new Error('redis client unavailable');
        }
        await ensureReady(redis, Math.max(ms, 2500));
        return withTimeout(Promise.resolve().then(() => fn(redis)), ms);
    }

    function memGet(map, key) {
        const entry = map.get(key);
        if (!entry) {
            return null;
        }
        if (now() >= entry.exp) {
            map.delete(key);
            return null;
        }
        return entry.value;
    }

    function memSetCapped(map, key, value, ttlMs, cap = 2000) {
        if (map.size >= cap && !map.has(key)) {
            const oldest = map.keys().next().value;
            if (oldest !== undefined) {
                map.delete(oldest);
            }
        }
        map.set(key, { value, exp: now() + ttlMs });
    }

    async function getJson(key, memMap) {
        try {
            const raw = await runRedis((r) => r.get(key));
            if (typeof raw === 'string') {
                return JSON.parse(raw);
            }
        } catch (err) {
            logRedisIssue(`GET failed (${err?.message || 'error'})`);
            return memGet(memMap, key);
        }
        return memGet(memMap, key);
    }

    async function setJson(key, value, ttlSeconds, memMap) {
        const serialized = JSON.stringify(value);
        memSetCapped(memMap, key, value, ttlSeconds * 1000, 2000);
        try {
            await runRedis((r) => r.set(key, serialized, 'EX', ttlSeconds));
        } catch (err) {
            logRedisIssue(`SET failed (${err?.message || 'error'})`);
        }
    }

    return {
        hashInput: (model, prompt, text) => sha256([model, prompt, text].join('\u0000')),
        sha256Url: (url) => sha256(url),

        async getItem(step, hash) {
            return getJson(itemCacheKey(step, hash), memItems);
        },
        async setItem(step, hash, value) {
            return setJson(itemCacheKey(step, hash), value, ITEM_TTL_SECONDS, memItems);
        },

        async getSourceLastGood(url) {
            return getJson(sourceCacheKey(sha256(url)), memSources);
        },
        async setSourceLastGood(url, data) {
            return setJson(sourceCacheKey(sha256(url)), { savedAt: now(), data }, SOURCE_TTL_SECONDS, memSources);
        },

        async getSnapshot(group) {
            return getJson(snapshotKey(group), memSnapshots);
        },
        async setSnapshot(group, snapshot) {
            return setJson(snapshotKey(group), snapshot, SNAPSHOT_TTL_SECONDS, memSnapshots);
        },

        async acquireLock(group) {
            const key = lockKey(group);
            const token = newToken();
            try {
                const result = await runRedis((r) => r.set(key, token, 'NX', 'EX', LOCK_TTL_SECONDS));
                return result === 'OK' ? token : null;
            } catch (err) {
                logRedisIssue(`LOCK failed (${err?.message || 'error'})`);
                const existing = memLocks.get(key);
                if (existing && now() < existing.exp) {
                    return null;
                }
                memLocks.set(key, { token, exp: now() + LOCK_TTL_SECONDS * 1000 });
                return token;
            }
        },

        async releaseLock(group, token) {
            if (!token) {
                return false;
            }
            const key = lockKey(group);
            const existing = memLocks.get(key);
            if (existing && existing.token === token) {
                memLocks.delete(key);
            }
            try {
                const result = await runRedis((r) => r.eval(RELEASE_LOCK_SCRIPT, 1, key, token));
                return result === 1;
            } catch (err) {
                logRedisIssue(`UNLOCK failed (${err?.message || 'error'})`);
                return false;
            }
        },

        async close() {
            if (client && typeof client.quit === 'function') {
                try {
                    await client.quit();
                } catch {
                    // Ignore close errors
                }
            }
        },
    };
}
