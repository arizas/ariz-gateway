import { getPayer, setPayer } from './monitors.js';

/**
 * Express middleware deciding who may ask for an account's accounting data, and
 * who pays for monitoring it. With no `accountGate` billing is off and everyone
 * may. Runs after `auth`, which sets req.accountId.
 *
 * An account nobody (valid) pays for is claimed by the requester, who is billed
 * for it from then on, if they can pay. Asking for its `/status` is the
 * exception: the app does that by itself, in the background, so it must never
 * start a charge.
 */
export function createMonitorGate({ accountGate, dataDir }) {
    return async (req, res, next) => {
        const target = req.params.accountId;
        req.targetAccountId = target; // Express resets req.params in the mounted router
        if (!accountGate) return next();

        // Is the account currently covered by a valid payer?
        let covered = false;
        const payer = getPayer(dataDir, target);
        if (payer) {
            try { covered = await accountGate(payer); } catch { covered = false; }
        }
        if (covered) return next();

        // Try to claim it for the authenticated requester (the payer).
        // Compared without case or trailing slash: the router ignores both.
        const isStatus = /^\/status\/?$/i.test(req.path);
        const requester = req.accountId;
        let canPay = false;
        if (!isStatus) {
            try { canPay = await accountGate(requester); } catch { canPay = false; } // fail closed
        }
        if (!canPay) {
            return res.status(402).json({
                error: 'authorization_required',
                accountId: target,
                message: 'This account is not being monitored. Log in with an account that has authorized the gateway (authorize_deduction on arizcredits.near) and holds ARIZ, then load this account to start monitoring it — you will be billed for it.',
            });
        }
        setPayer(dataDir, target, requester);
        next();
    };
}
