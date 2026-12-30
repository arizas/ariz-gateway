import { describe, test, beforeEach, afterEach } from 'node:test';
import { equal, deepEqual, match } from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createIntentsRouter, SALT_TTL_MILLIS } from './index.js';
import { FASTNEAR } from '../accesskeys/fastnear.js';
import { createPaymentGate } from '../../arizcredits/payment-gate.js';
import { readUsage } from '../../arizcredits/usage.js';

describe('/api/intents', () => {
    let dir, servers, chain, clock;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'ariz-intents-'));
        servers = [];
        clock = 1_000_000;
        chain = { calls: [], rateLimitNext: 0, salt: 'aabbccdd' };
        chain.fetchImpl = async (url, init) => {
            chain.calls.push({ url, params: JSON.parse(init.body).params, authorization: init.headers.Authorization });
            if (chain.rateLimitNext > 0) {
                chain.rateLimitNext--;
                return new Response('Rate limits exceeded', { status: 429 });
            }
            const result = [...Buffer.from(JSON.stringify(chain.salt))];
            return new Response(JSON.stringify({ jsonrpc: '2.0', result: { result } }));
        };
    });
    afterEach(() => servers.forEach((server) => server.close()));

    async function start(options = {}) {
        const app = express();
        // Stand-in for the NEP-413 auth middleware: the header names the account.
        app.use('/api/intents', (req, res, next) => {
            req.accountId = req.headers.authorization.slice('Bearer '.length);
            next();
        }, createIntentsRouter({
            dataDir: dir, paymentGate: createPaymentGate(null), apiKey: 'KEY', fetchImpl: chain.fetchImpl, pauses: [1, 1], now: () => clock, ...options,
        }));
        const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        servers.push(server);
        return async (path, signedIn = 'bob.near') => {
            const res = await fetch(`http://localhost:${server.address().port}/api/intents${path}`, {
                headers: { authorization: `Bearer ${signedIn}` },
            });
            return { status: res.status, body: await res.json() };
        };
    }

    test('reads the salt from intents.near with the API key', async () => {
        const get = await start();
        deepEqual(await get('/salt'), { status: 200, body: { salt: 'aabbccdd' } });
        equal(chain.calls.length, 1);
        const [{ url, params, authorization }] = chain.calls;
        equal(url, FASTNEAR.rpc);
        equal(authorization, 'Bearer KEY');
        equal(params.account_id, 'intents.near');
        equal(params.method_name, 'current_salt');
    });

    test('bills the read to the user it was made for, and nothing for a kept answer', async () => {
        const get = await start();
        await get('/salt', 'bob.near');
        await get('/salt', 'carol.near');
        deepEqual(readUsage(dir), { 'bob.near': { 'rpc.mainnet.fastnear.com': 1 } });

        clock += SALT_TTL_MILLIS;
        await get('/salt', 'carol.near');
        deepEqual(readUsage(dir), {
            'bob.near': { 'rpc.mainnet.fastnear.com': 1 },
            'carol.near': { 'rpc.mainnet.fastnear.com': 1 },
        });
    });

    test('an account that cannot pay gets no salt, kept or not, but still the config', async () => {
        const get = await start({
            oneClickApiKey: 'K1', paymentGate: createPaymentGate(async (accountId) => accountId === 'bob.near'),
        });
        equal((await get('/salt', 'poor.near')).status, 402);
        equal(chain.calls.length, 0);
        equal((await get('/salt', 'bob.near')).status, 200);
        equal((await get('/salt', 'poor.near')).status, 402);
        equal((await get('/config', 'poor.near')).status, 200);
        deepEqual(readUsage(dir), { 'bob.near': { 'rpc.mainnet.fastnear.com': 1 } });
    });

    test('waits out a rate limit, and does not bill what was turned away', async () => {
        const get = await start();
        chain.rateLimitNext = 2;
        deepEqual(await get('/salt'), { status: 200, body: { salt: 'aabbccdd' } });
        equal(chain.calls.length, 3);
        deepEqual(readUsage(dir), { 'bob.near': { 'rpc.mainnet.fastnear.com': 1 } });
    });

    test('one read serves everyone, until it is too old', async () => {
        const get = await start();
        await Promise.all([get('/salt'), get('/salt'), get('/salt')]);
        equal(chain.calls.length, 1);

        chain.salt = '11223344';
        clock += SALT_TTL_MILLIS - 1;
        equal((await get('/salt')).body.salt, 'aabbccdd');
        clock += 1;
        equal((await get('/salt')).body.salt, '11223344');
        equal(chain.calls.length, 2);
    });

    test('a failed read is an error, and is not kept', async () => {
        const get = await start();
        chain.rateLimitNext = 3;
        const failed = await get('/salt');
        equal(failed.status, 502);
        match(failed.body.message, /429/);
        equal((await get('/salt')).status, 200);
    });

    test('an answer that is no salt is an error', async () => {
        const get = await start();
        chain.salt = 'nonsense';
        const { status, body } = await get('/salt');
        equal(status, 502);
        match(body.message, /unexpected intents salt/);
    });

    test('config hands out the 1Click key, or says it is not configured', async () => {
        const configured = await start({ oneClickApiKey: 'K1', oneClickApiUrl: 'https://oneclick.example.test' });
        deepEqual(await configured('/config'), { status: 200, body: { apiUrl: 'https://oneclick.example.test', apiKey: 'K1' } });
        equal((await (await start({ oneClickApiKey: 'K1' }))('/config')).body.apiUrl, 'https://1click.chaindefuser.com');
        const { status, body } = await (await start())('/config');
        equal(status, 404);
        equal(body.error, 'not_configured');
    });
});
