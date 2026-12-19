import { describe, test, before, after, beforeEach } from 'node:test';
import { equal } from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createMonitorGate } from './monitor-gate.js';
import { getPayer, setPayer } from './monitors.js';

describe('who pays for monitoring an account', () => {
    let dir;
    let server;
    let paying;
    const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}/api/accounting/${path}`)).status;

    before(async () => {
        const app = express();
        app.use('/api/accounting/:accountId',
            (req, res, next) => { req.accountId = 'me.near'; next(); },
            (req, res, next) => createMonitorGate({ accountGate: async (id) => paying.has(id), dataDir: dir })(req, res, next),
            (req, res) => res.json({ target: req.targetAccountId }));
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    });
    after(() => server.close());
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'ariz-gate-'));
        paying = new Set(['me.near']);
    });

    test('loading an unmonitored account makes the requester its payer', async () => {
        equal(await get('a.near/download/json'), 200);
        equal(getPayer(dir, 'a.near'), 'me.near');
    });

    test('asking for its status does not, however the path is written', async () => {
        for (const path of ['a.near/status', 'a.near/status/', 'a.near/STATUS', 'a.near/status?x=1']) {
            equal(await get(path), 402, path);
            equal(getPayer(dir, 'a.near'), null, path);
        }
    });

    test('nor does it take over from a payer who can no longer pay', async () => {
        setPayer(dir, 'a.near', 'gone.near');
        equal(await get('a.near/status'), 402);
        equal(getPayer(dir, 'a.near'), 'gone.near');
    });

    test('the status of a paid account is open to any signed-in user', async () => {
        setPayer(dir, 'a.near', 'other.near');
        paying = new Set(['other.near']);
        equal(await get('a.near/status'), 200);
        equal(getPayer(dir, 'a.near'), 'other.near');
    });
});
