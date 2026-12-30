import express from 'express';
import { createFastNearClient } from '../accesskeys/fastnear.js';
import { recordUsage } from '../../arizcredits/usage.js';

// What the app needs to sign in to the 1Click confidential-intents API
// (arizas/Ariz-Portfolio#75).
//
//   GET /api/intents/config → { apiUrl, apiKey }
//   GET /api/intents/salt   → { salt }, 8 hex characters
//
// config: the frontend needs the partner x-api-key to call 1Click (auth +
// confidential history/balances); the key is a gateway secret, handed out only
// to NEP-413-authenticated users. The actual account authentication against
// 1Click happens client-side with a wallet-signed NEP-413 message — this key
// only opens the API channel, it grants no access to other accounts'
// confidential data.
//
// salt: intents.near's current_salt, which goes into the nonce of that signed
// message. Straight from a browser FastNear answers without a key, and turns
// it away when the user's address has asked for too much. Behind the payment
// gate, and the FastNear request is billed to the signed-in user it was made
// for. The salt is the same for everyone, so an answer is kept for a while; one
// from there sends nothing upstream and costs nothing.
//
// config costs nothing upstream, so it is neither gated nor billed.

const INTENTS_CONTRACT_ID = 'intents.near';
const DEFAULT_ONECLICK_API_URL = 'https://1click.chaindefuser.com';
// Short, since the contract can change its salt.
export const SALT_TTL_MILLIS = 60_000;
// The app gives up on the gateway after 30 seconds: all tries fit within that.
const TIMEOUT_MILLIS = 7000;
const PAUSES = [1000, 3000];

/**
 * @param {object} opts
 * @param {string} opts.dataDir
 * @param {Function} opts.paymentGate middleware for what costs FastNear requests
 * @param {string} [opts.apiKey] FASTNEAR_API_KEY
 * @param {string} [opts.oneClickApiKey] ONECLICK_API_KEY; without it config answers 404
 * @param {string} [opts.oneClickApiUrl]
 * @param {Function} [opts.fetchImpl]
 * @param {number[]} [opts.pauses] before each retry of a 429, 5xx or timeout
 * @param {Function} [opts.now]
 */
export function createIntentsRouter({
    dataDir, paymentGate, apiKey, oneClickApiKey, oneClickApiUrl = DEFAULT_ONECLICK_API_URL,
    fetchImpl, pauses = PAUSES, now = Date.now,
}) {
    let cached = null;  // { salt, at }
    let pending = null; // the read under way, shared by everyone asking meanwhile

    async function readSalt(payer) {
        const client = createFastNearClient({
            apiKey, fetchImpl, pauses, timeoutMillis: TIMEOUT_MILLIS,
            onRequest: (host) => recordUsage(dataDir, payer, host),
        });
        const salt = await client.view(INTENTS_CONTRACT_ID, 'current_salt', {}, 'final');
        if (!/^[0-9a-f]{8}$/i.test(salt)) throw new Error(`unexpected intents salt: ${JSON.stringify(salt)}`);
        cached = { salt, at: now() };
        return salt;
    }

    function currentSalt(payer) {
        if (cached && now() - cached.at < SALT_TTL_MILLIS) return cached.salt;
        pending ??= readSalt(payer).finally(() => { pending = null; });
        return pending;
    }

    const router = express.Router();

    router.get('/config', (req, res) => {
        if (!oneClickApiKey) {
            return res.status(404).json({
                error: 'not_configured',
                message: 'Confidential intents access is not configured on this gateway (ONECLICK_API_KEY is not set).',
            });
        }
        res.json({ apiUrl: oneClickApiUrl, apiKey: oneClickApiKey });
    });

    router.get('/salt', paymentGate, async (req, res) => {
        try {
            const salt = await currentSalt(req.accountId);
            res.setHeader('cache-control', 'no-cache');
            res.json({ salt });
        } catch (e) {
            console.error('[intents] salt:', e);
            res.status(502).json({ error: 'fastnear', message: e.message });
        }
    });
    return router;
}
