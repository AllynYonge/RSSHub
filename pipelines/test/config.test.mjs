import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { DEFAULTS, createConfigLoader } from '../lib/config.mjs';
import { createLoggerSpy, makeTempDir } from './helpers.mjs';

function writeRules(path, data, mtimeMs) {
    writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
    utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
}

const baseRules = {
    defaults: { model: 'auto/kimi-k3.2-flash', minScore: 5, syncBudgetMs: 8000 },
    presets: {
        default: [
            { type: 'aiFilterScore', minScore: 5, showScoreBadge: true, prompt: 'score prompt' },
            { type: 'aiTranslate', keepOriginalTitle: false, includeOriginalTitleInDescription: true },
        ],
        scoreOnly: ['score'],
    },
};

test('config: validates and normalizes defaults and presets (array, object.pipeline, and alias strings)', (t) => {
    const tDir = makeTempDir(t);
    const file = join(tDir, 'rules.json');
    writeRules(
        file,
        {
            ...baseRules,
            presets: {
                ...baseRules.presets,
                combo: { pipeline: [{ type: 'score' }] },
            },
        },
        1_700_000_000_000
    );
    const loader = createConfigLoader({ configPath: file, logger: createLoggerSpy() });
    const rules = loader.getRules();
    assert.equal(rules.defaults.model, 'auto/kimi-k3.2-flash');
    assert.equal(rules.defaults.syncBudgetMs, 8000);
    assert.equal(rules.defaults.concurrency, 3);
    assert.equal(rules.presets.default.length, 2);
    assert.equal(rules.presets.default[0].showScoreBadge, true);
    assert.equal(rules.presets.scoreOnly[0].type, 'aiFilterScore', 'alias "score" normalizes to aiFilterScore');
    assert.equal(rules.presets.scoreOnly[0].minScore, 5);
    assert.equal(rules.presets.combo[0].type, 'aiFilterScore', 'object.pipeline form and alias supported');
});

test('config: hot reloads on mtimeMs/size change and reuses cached reference when unchanged', (t) => {
    const tDir = makeTempDir(t);
    const file = join(tDir, 'rules.json');
    writeRules(file, baseRules, 1_700_000_000_000);
    const loader = createConfigLoader({ configPath: file, logger: createLoggerSpy() });
    const first = loader.getRules();
    assert.equal(loader.getRules(), first);

    const updated = structuredClone(baseRules);
    updated.presets.default[0].minScore = 8;
    writeRules(file, updated, 1_700_000_060_000);
    const next = loader.getRules();
    assert.notEqual(next, first);
    assert.equal(next.presets.default[0].minScore, 8);
});

test('config: bad JSON or invalid preset schema keeps last valid config and recovers without throwing', (t) => {
    const tDir = makeTempDir(t);
    const file = join(tDir, 'rules.json');
    writeRules(file, baseRules, 1_700_000_000_000);
    const logger = createLoggerSpy();
    const loader = createConfigLoader({ configPath: file, logger });
    assert.equal(loader.getRules().presets.default[0].minScore, 5);

    writeRules(file, '{"presets": broken', 1_700_000_010_000);
    assert.equal(loader.getRules().presets.default[0].minScore, 5);
    assert.ok(logger.errors.length >= 1);

    const badScore = structuredClone(baseRules);
    badScore.presets.default[0].minScore = 99;
    writeRules(file, badScore, 1_700_000_020_000);
    assert.equal(loader.getRules().presets.default[0].minScore, 5);

    const badBadge = structuredClone(baseRules);
    badBadge.presets.default[0].showScoreBadge = 'yes';
    writeRules(file, badBadge, 1_700_000_030_000);
    assert.equal(loader.getRules().presets.default[0].showScoreBadge, true);

    const recovered = structuredClone(baseRules);
    recovered.presets.default[0].minScore = 7;
    writeRules(file, recovered, 1_700_000_040_000);
    assert.equal(loader.getRules().presets.default[0].minScore, 7);
});

test('config: missing file at startup returns safe defaults + empty presets without throwing', () => {
    const loader = createConfigLoader({ configPath: '/nonexistent/rules.json', logger: createLoggerSpy() });
    const rules = loader.getRules();
    assert.deepEqual(rules.presets, {});
    assert.equal(rules.defaults.syncBudgetMs, DEFAULTS.syncBudgetMs);
    assert.equal(rules.defaults.minScore, DEFAULTS.minScore);
});
