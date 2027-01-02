import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createStore,
    ITEM_TTL_SECONDS,
    LOCK_TTL_SECONDS,
    SNAPSHOT_TTL_SECONDS,
    SOURCE_TTL_SECONDS,
    itemCacheKey,
    lockKey,
    snapshotKey,
    sourceCacheKey,
} from '../lib/store.mjs';
import { sha256 } from '../lib/utils.mjs';
import { FakeRedis, createLoggerSpy } from './helpers.mjs';

test('store: all keys use aihub:v1: prefix with mandatory EX TTLs and NX EX 60 locks, never touching rsshub:*', async () => {
    const fakeRedis = new FakeRedis();
    const store = createStore({ redisClient: fakeRedis, logger: createLoggerSpy() });

    await store.setItem('aiFilterScore', 'abc123', { score: 8, reason: 'ok' });
    await store.setSourceLastGood('http://127.0.0.1:1200/feed', { title: 'F', item: [{ title: 'a' }] });
    await store.setSnapshot('test', { builtAt: 1, freshUntil: 2 });

    const expectedItemKey = itemCacheKey('aiFilterScore', 'abc123');
    assert.equal(expectedItemKey, 'aihub:v1:item:aiFilterScore:abc123');
    assert.equal(fakeRedis.ttlSeconds(expectedItemKey), ITEM_TTL_SECONDS);
    assert.equal(fakeRedis.ttlSeconds(sourceCacheKey(sha256('http://127.0.0.1:1200/feed'))), SOURCE_TTL_SECONDS);
    assert.equal(fakeRedis.ttlSeconds(snapshotKey('test')), SNAPSHOT_TTL_SECONDS);

    assert.deepEqual(await store.getItem('aiFilterScore', 'abc123'), { score: 8, reason: 'ok' });

    const t1 = await store.acquireLock('g');
    assert.ok(t1);
    assert.equal(fakeRedis.ttlSeconds(lockKey('g')), LOCK_TTL_SECONDS);
    assert.equal(await store.acquireLock('g'), null);
    assert.equal(await store.releaseLock('g', t1), true);

    const setCalls = fakeRedis.calls.filter((c) => c[0] === 'set');
    assert.ok(setCalls.length >= 5);
    for (const call of setCalls) {
        assert.ok(call.slice(3).map(String).includes('EX'), `SET ${call[1]} must include EX`);
        assert.ok(String(call[1]).startsWith('aihub:v1:'));
    }
    for (const call of fakeRedis.calls) {
        const keyArg = call[0] === 'eval' ? call[2] : call[1];
        assert.ok(!String(keyArg).startsWith('rsshub:'), `must never touch rsshub keys: ${keyArg}`);
    }
});

test('store: falls back to in-memory cache and locks when Redis commands fail', async () => {
    const brokenRedis = {
        status: 'ready',
        async get() {
            throw new Error('ECONNREFUSED');
        },
        async set() {
            throw new Error('ECONNREFUSED');
        },
        async eval() {
            throw new Error('ECONNREFUSED');
        },
    };
    const store = createStore({ redisClient: brokenRedis, logger: createLoggerSpy() });
    await store.setItem('aiTranslate', 'h1', { titleZh: '题', textZh: '文' });
    assert.deepEqual(await store.getItem('aiTranslate', 'h1'), { titleZh: '题', textZh: '文' });

    const lock1 = await store.acquireLock('g');
    assert.ok(lock1);
    assert.equal(await store.acquireLock('g'), null);
    await store.releaseLock('g', lock1);
    assert.ok(await store.acquireLock('g'));
});

test('store: waits for lazy Redis client ready event before issuing commands (no offline-queue stream error)', async () => {
    const listeners = {};
    const fake = {
        status: 'wait',
        connectCalls: 0,
        async connect() {
            this.connectCalls++;
            setTimeout(() => {
                this.status = 'ready';
                (listeners.ready || []).forEach((fn) => fn());
            }, 20);
        },
        once(ev, fn) {
            (listeners[ev] ||= []).push(fn);
        },
        off(ev, fn) {
            listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn);
        },
        on(ev, fn) {
            this.once(ev, fn);
        },
        async get(key) {
            if (this.status !== 'ready') {
                throw new Error('Stream isn\'t writeable and enableOfflineQueue options is false');
            }
            return JSON.stringify({ score: 9 });
        },
    };
    const store = createStore({ redisClient: fake, logger: createLoggerSpy() });
    const item = await store.getItem('aiFilterScore', 'hash1');
    assert.deepEqual(item, { score: 9 });
    assert.equal(fake.connectCalls, 1);
    assert.equal(fake.status, 'ready');
});
