const express = require('express');
const router = express.Router();
const axios = require('axios');
const SlipLog = require('../models/SlipLog');
const SyncSettings = require('../models/SyncSettings');
const { FortpesaService } = require('../services/fortpesaService');

const fortpesa = new FortpesaService();

// ── Idempotency key helper ────────────────────────────────────────────────────
function makeIdempotencyKey(prefix) {
    const ts = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 9);
    return `${prefix}-${ts}-${rand}`.replace(/[^A-Za-z0-9._:-]/g, '-');
}

/**
 * Normalise a Kenyan phone number to Fortpesa format: 254XXXXXXXXX (12 digits).
 * Accepts: 0712345678, +254712345678, 254712345678.
 * Returns null if invalid.
 */
function normalizeFortpesaPhone(phone) {
    const digits = String(phone).replace(/\D/g, '');
    if (digits.startsWith('254') && digits.length === 12) return digits;
    if (digits.startsWith('0') && digits.length === 10) return `254${digits.slice(1)}`;
    return null;
}

// ── Pricing ───────────────────────────────────────────────────────────────────
// Price per 5-game bracket is set by the admin in SyncSettings.pricePerBracket (whole KES).
// Falls back to KES 100 if the DB record hasn't been seeded yet.
const GAMES_PER_BRACKET = 5;
const DEFAULT_PRICE_KES = 100;

async function getPricePerBracketKes() {
    const settings = await SyncSettings.findById('global').select('pricePerBracket').lean();
    const price = settings?.pricePerBracket;
    return (typeof price === 'number' && price >= 1) ? price : DEFAULT_PRICE_KES;
}

// Returns whole KES (Fortpesa format). Callers that need cents multiply by 100.
async function calcAmountKes(gameCount) {
    const pricePerBracket = await getPricePerBracketKes();
    const brackets = Math.ceil(gameCount / GAMES_PER_BRACKET);
    return brackets * pricePerBracket;
}

// ── Safe formatter ────────────────────────────────────────────────────────────
function safeFmt(val, dp = 2) {
    const n = parseFloat(val)
    return isNaN(n) ? '—' : n.toFixed(dp)
}

// ── Prediction generators ─────────────────────────────────────────────────────

/** 1X2 prediction using weighted-random from decimal odds */
function generate1X2(game) {
    const raw = game.odds || {}
    const pool = []
    const add = (name, label, v) => {
        const n = parseFloat(v)
        if (!isNaN(n) && n > 1) pool.push({ name, label, odd: n })
    }
    add('home', '1', raw.home)
    add('draw', 'X', raw.draw)
    add('away', '2', raw.away)

    const home = game.home_team || (game.match || '').split(' vs ')[0] || 'Home'
    const away = game.away_team || (game.match || '').split(' vs ')[1] || 'Away'

    if (!pool.length) {
        return {
            label: '1', outcome: 'home', odd: null, confidence: 50,
            reasoning: `No odds available — ${home} picked as default.`
        }
    }

    const weights = pool.map((o) => 1 / o.odd)
    const wTotal = weights.reduce((a, b) => a + b, 0)
    const norm = weights.map((w) => w / wTotal)

    let rand = Math.random()
    let picked = pool[pool.length - 1]
    for (let i = 0; i < pool.length; i++) {
        rand -= norm[i]
        if (rand <= 0) { picked = pool[i]; break }
    }

    const conf = Math.round(norm[pool.indexOf(picked)] * 100)
    const oddStr = safeFmt(picked.odd)

    const reasons = {
        home: `${home} are favoured at home (${oddStr}) — a win is the most likely outcome.`,
        draw: `The match looks evenly balanced (${oddStr}) — expect a hard-fought draw.`,
        away: `${away} are the value pick away (${oddStr}) — they have the edge here.`,
    }

    return {
        label: picked.label, outcome: picked.name, odd: picked.odd,
        confidence: conf, reasoning: reasons[picked.name]
    }
}

/** GG (Both Teams to Score) prediction */
function generateGG(game) {
    const raw = game.gg || {}
    const yes = parseFloat(raw.yes)
    const no = parseFloat(raw.no)

    const home = game.home_team || (game.match || '').split(' vs ')[0] || 'Home'
    const away = game.away_team || (game.match || '').split(' vs ')[1] || 'Away'

    // If no GG odds available, derive from 1X2: high-scoring games more likely GG
    if (isNaN(yes) || isNaN(no)) {
        const homeOdd = parseFloat(raw.home || (game.odds || {}).home)
        const awayOdd = parseFloat(raw.away || (game.odds || {}).away)
        // If both teams are competitive (neither > 4.0), lean GG Yes
        const likely = (!isNaN(homeOdd) && !isNaN(awayOdd) && homeOdd < 4 && awayOdd < 4)
        return {
            outcome: likely ? 'yes' : 'no',
            label: likely ? 'GG Yes' : 'GG No',
            odd: null,
            confidence: likely ? 58 : 55,
            reasoning: likely
                ? `Both ${home} and ${away} have strong attacking records — expect goals at both ends.`
                : `One side is dominant enough to keep a clean sheet here.`,
        }
    }

    // Weighted pick between yes and no
    const wYes = 1 / yes
    const wNo = 1 / no
    const total = wYes + wNo
    const pYes = wYes / total

    const goGG = Math.random() < pYes
    const picked = goGG ? yes : no
    const conf = Math.round((goGG ? pYes : 1 - pYes) * 100)
    const oddStr = safeFmt(picked)

    return {
        outcome: goGG ? 'yes' : 'no',
        label: goGG ? 'GG Yes' : 'GG No',
        odd: picked,
        confidence: conf,
        reasoning: goGG
            ? `Both ${home} and ${away} are likely to score (${oddStr}) — a goalfest is expected.`
            : `Expect a tight game — at least one side is likely to keep a clean sheet (${oddStr}).`,
    }
}

/** Build full prediction card with both 1X2 and GG */
function buildPredictionCard(game) {
    const pred1x2 = generate1X2(game)
    const predGG = generateGG(game)

    const home = game.home_team || (game.match || '').split(' vs ')[0] || '?'
    const away = game.away_team || (game.match || '').split(' vs ')[1] || '?'

    const pickLabel1x2 =
        pred1x2.outcome === 'home' ? `${home} to Win`
            : pred1x2.outcome === 'draw' ? 'Draw'
                : `${away} to Win`

    return {
        match: game.match || `${home} vs ${away}`,
        league: game.league || '',
        // 1X2
        h2h: {
            pick: pickLabel1x2,
            outcome: pred1x2.label,
            odd: pred1x2.odd != null ? safeFmt(pred1x2.odd) : '—',
            confidence: pred1x2.confidence,
            reasoning: pred1x2.reasoning,
            tip: `${pred1x2.label} @ ${pred1x2.odd != null ? safeFmt(pred1x2.odd) : '—'} · ${pred1x2.confidence}% confidence`,
        },
        // GG
        gg: {
            pick: predGG.label,
            outcome: predGG.outcome,
            odd: predGG.odd != null ? safeFmt(predGG.odd) : '—',
            confidence: predGG.confidence,
            reasoning: predGG.reasoning,
            tip: `${predGG.label} @ ${predGG.odd != null ? safeFmt(predGG.odd) : '—'} · ${predGG.confidence}% confidence`,
        },
    }
}

// ── Routes ────────────────────────────────────────────────────────────────────

/**
 * GET /api/payment/price
 * Public — returns the current price per 5-game bracket in KES.
 * Used by the frontend to display accurate pricing without auth.
 */
router.get('/price', async (req, res) => {
    try {
        const pricePerBracket = await getPricePerBracketKes();
        return res.status(200).json({ pricePerBracket, gamesPerBracket: GAMES_PER_BRACKET });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/payment/initialize
 * Body: { phone, games[] }
 * Derives amount from game count (100 per 5 games).
 */
router.post('/initialize', async (req, res) => {
    try {
        const { phone, games } = req.body

        if (!phone) return res.status(400).json({ error: 'phone is required' })
        if (!games?.length) return res.status(400).json({ error: 'At least one game required' })

        // Tiered pricing — cents for Paystack
        const amount = (await calcAmountKes(games.length)) * 100

        // Paystack requires an email — derive one from phone
        const digits = phone.replace(/\D/g, '')
        const email = `${digits}@oddshub.pay`

        // Log the slip attempt
        const slipLog = await SlipLog.create({
            phone,
            email,
            game_count: games.length,
            amount_cents: amount,
            games: games.map((g) => ({
                game_id: g.game_id,
                match: g.match,
                league: g.league,
                odds: g.odds,
                gg: g.gg,
            })),
            status: 'pending',
            ip: req.ip || '',
            userAgent: req.headers['user-agent'] || '',
        })

        const response = await axios.post(
            'https://api.paystack.co/transaction/initialize',
            {
                email,
                amount,
                currency: process.env.PAYSTACK_CURRENCY || 'KES',
                metadata: {
                    phone,
                    slip_log_id: slipLog._id.toString(),
                    games,
                    custom_fields: [{
                        display_name: 'Phone',
                        variable_name: 'phone',
                        value: phone,
                    }],
                },
                channels: ['card', 'mobile_money', 'bank'],
            },
            {
                headers: {
                    Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
                    'Content-Type': 'application/json',
                },
            }
        )

        const { access_code, reference, authorization_url } = response.data.data

        // Save the reference to the log
        await SlipLog.findByIdAndUpdate(slipLog._id, { reference })

        return res.status(200).json({
            access_code,
            reference,
            authorization_url,
            amount,
            amount_display: `KES ${(amount / 100).toFixed(2)}`,
        })

    } catch (err) {
        const msg = err.response?.data?.message || err.message
        console.error('[Payment Init Error]', msg)
        return res.status(500).json({ error: msg })
    }
})

/**
 * GET /api/payment/verify/:reference
 * Adds a 3-second artificial delay before generating predictions
 * so users see the "Verifying odds…" loader (builds trust).
 */
router.get('/verify/:reference', async (req, res) => {
    try {
        const response = await axios.get(
            `https://api.paystack.co/transaction/verify/${req.params.reference}`,
            { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` } }
        )

        const data = response.data.data

        if (data.status !== 'success') {
            return res.status(200).json({
                status: data.status,
                reference: data.reference,
                amount: data.amount,
                currency: data.currency,
                paid_at: data.paid_at,
            })
        }

        // 3-second "analysis" delay — makes prediction feel considered
        await new Promise((r) => setTimeout(r, 3000))

        // Generate predictions
        const games = data.metadata?.games || []
        const predictions = games.map(buildPredictionCard)

        // Update the slip log to paid
        const slipLogId = data.metadata?.slip_log_id
        if (slipLogId) {
            await SlipLog.findByIdAndUpdate(slipLogId, {
                status: 'paid',
                paid_at: new Date(data.paid_at || Date.now()),
            }).catch(() => { }) // non-critical
        }

        console.log(
            `[Payment] Verified ${data.reference} | ${games.length} games | ` +
            `${predictions.length} predictions generated`
        )

        return res.status(200).json({
            status: 'success',
            reference: data.reference,
            amount: data.amount,
            currency: data.currency,
            paid_at: data.paid_at,
            predictions,
        })

    } catch (err) {
        const msg = err.response?.data?.message || err.message
        console.error('[Payment Verify Error]', msg)
        return res.status(500).json({ error: msg })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
// Fortpesa (M-Pesa STK Push) payment routes
// ═════════════════════════════════════════════════════════════════════════════

/**
 * POST /api/payment/fortpesa/initialize
 * Body: { phone, games[] }
 * Derives amount from game count (100 per 5 games), creates a SlipLog,
 * then initiates an M-Pesa STK Push via Fortpesa.
 *
 * Returns: { uuid, status, amount, platform_fee, phone, account_reference, … }
 */
router.post('/fortpesa/initialize', async (req, res) => {
    try {
        const { phone, games } = req.body;

        if (!phone) return res.status(400).json({ error: 'phone is required' });
        if (!games?.length) return res.status(400).json({ error: 'At least one game required' });

        // Normalise phone to 254XXXXXXXXX (Fortpesa requirement)
        const normalizedPhone = normalizeFortpesaPhone(phone);
        if (!normalizedPhone) {
            return res.status(400).json({
                error: 'Invalid phone number. Use format 254712345678 or 0712345678.',
            });
        }

        // Tiered pricing — whole KES for Fortpesa
        const amount = await calcAmountKes(games.length);
        if (amount <= 0) {
            return res.status(400).json({ error: 'Invalid amount' });
        }

        // Account reference ≤ 12 chars, description ≤ 13 chars
        const accountReference = `ODD${Date.now().toString(36).toUpperCase().slice(0, 6)}`.slice(0, 12);
        const description = 'Predictions'.slice(0, 13);

        // Log the slip attempt (pending, provider = fortpesa)
        const slipLog = await SlipLog.create({
            phone: normalizedPhone,
            email: `${normalizedPhone.replace(/\D/g, '')}@oddshub.pay`,
            game_count: games.length,
            amount_cents: amount * 100,
            games: games.map((g) => ({
                game_id: g.game_id,
                match: `${g.home_team} vs ${g.away_team}`,
                home_team: g.home_team,
                away_team: g.away_team,
                league: g.league || '',
                odds: {
                    home: g.odds?.home ?? null,
                    draw: g.odds?.draw ?? null,
                    away: g.odds?.away ?? null,
                },
                gg: { yes: g.gg?.yes ?? null, no: g.gg?.no ?? null },
            })),
            status: 'pending',
            provider: 'fortpesa',
            ip: req.ip || '',
            userAgent: req.headers['user-agent'] || '',
        });

        // Idempotency key derived from the slip log id (one per payment intent)
        const idemKey = makeIdempotencyKey(`odd-${slipLog._id}`);

        // Early wallet check — catch 402 before prompting the customer's phone
        try {
            const wallet = await fortpesa.getWalletBalance();
            const balance = typeof wallet?.balance === 'number' ? wallet.balance : parseFloat(wallet?.balance);
            if (!isNaN(balance) && balance < 10) {
                await SlipLog.findByIdAndUpdate(slipLog._id, { status: 'abandoned' }).catch(() => {});
                return res.status(402).json({
                    error: 'Service temporarily unavailable — please try again shortly.',
                    code: 'INSUFFICIENT_CREDIT',
                });
            }
        } catch (walletErr) {
            console.warn('[Fortpesa] Wallet balance check failed:', walletErr.message);
            // Non-fatal if the balance endpoint itself is down — STK will surface 402 if needed
        }

        // Initiate STK Push
        let stkData;
        try {
            stkData = await fortpesa.createStkPush({
                amount,
                phone: normalizedPhone,
                channelId: fortpesa.channelId,
                accountReference,
                description,
                idempotencyKey: idemKey,
            });
        } catch (stkErr) {
            // Mark slip as abandoned if STK fails outright
            await SlipLog.findByIdAndUpdate(slipLog._id, { status: 'abandoned' }).catch(() => {});
            const msg = stkErr.response?.data?.error?.code || stkErr.message;
            return res.status(502).json({ error: `Fortpesa STK failed: ${msg}` });
        }

        // Save the Fortpesa uuid to the slip log
        await SlipLog.findByIdAndUpdate(slipLog._id, {
            fortpesaUuid: stkData.uuid,
            fortpesaStatus: stkData.status,
            platform_fee: stkData.platform_fee ?? null,
        });

        return res.status(201).json({
            uuid: stkData.uuid,
            status: stkData.status,
            amount: stkData.amount,
            platform_fee: stkData.platform_fee,
            phone: stkData.phone,
            account_reference: stkData.account_reference,
            provider_transaction_id: stkData.provider_transaction_id,
            amount_display: `KES ${stkData.amount}`,
        });
    } catch (err) {
        const msg = err.response?.data?.error?.message || err.response?.data?.message || err.message;
        console.error('[Fortpesa Init Error]', msg);
        return res.status(500).json({ error: msg });
    }
});

/**
 * GET /api/payment/fortpesa/transactions/:uuid
 * Poll until terminal (success / failed / cancelled / expired).
 * On success, generates predictions (same shape as Paystack verify).
 */
router.get('/fortpesa/transactions/:uuid', async (req, res) => {
    try {
        const { uuid } = req.params;
        if (!uuid) return res.status(400).json({ error: 'Transaction uuid is required' });

        const tx = await fortpesa.getTransaction(uuid);
        const status = FortpesaService.normalizeStatus(tx.status);

        // If terminal and successful, generate predictions + update slip log
        if (status === 'success') {
            const slipLog = await SlipLog.findOne({ fortpesaUuid: uuid });
            if (slipLog && slipLog.status !== 'paid') {
                await new Promise((r) => setTimeout(r, 3000)); // "Verifying odds…" delay parity

                const games = slipLog.games || [];
                const predictions = games.map(buildPredictionCard);

                await SlipLog.findByIdAndUpdate(slipLog._id, {
                    status: 'paid',
                    fortpesaStatus: 'success',
                    paid_at: new Date(),
                }).catch(() => {});

                return res.status(200).json({
                    status: 'success',
                    uuid,
                    amount: tx.amount,
                    currency: 'KES',
                    paid_at: new Date().toISOString(),
                    predictions,
                });
            }
            if (slipLog && slipLog.status === 'paid') {
                // Already paid — return cached predictions if we can rebuild
                const games = slipLog.games || [];
                const predictions = games.map(buildPredictionCard);
                return res.status(200).json({
                    status: 'success',
                    uuid,
                    amount: tx.amount,
                    currency: 'KES',
                    paid_at: slipLog.paid_at ? new Date(slipLog.paid_at).toISOString() : new Date().toISOString(),
                    predictions,
                });
            }
        }

        // Terminal but not successful
        if (FortpesaService.isTerminal(status)) {
            await SlipLog.findOneAndUpdate(
                { fortpesaUuid: uuid },
                { fortpesaStatus: status, status: status === 'cancelled' || status === 'expired' ? 'abandoned' : 'pending' }
            ).catch(() => {});
            return res.status(200).json({
                status,
                uuid,
                amount: tx.amount,
                currency: 'KES',
                error: status === 'failed' ? 'Payment failed. Please try again.' : `Payment ${status}.`,
            });
        }

        // Still pending — client should keep polling
        return res.status(200).json({
            status: 'pending',
            uuid,
            amount: tx.amount,
            currency: 'KES',
        });
    } catch (err) {
        const code = err.response?.data?.error?.code;
        const msg = err.response?.data?.error?.message || err.message;
        if (code === 'TRANSACTION_NOT_FOUND' || err.response?.status === 404) {
            return res.status(404).json({ error: 'Transaction not found' });
        }
        console.error('[Fortpesa Transaction Error]', msg);
        return res.status(500).json({ error: msg });
    }
});

/**
 * POST /api/payment/fortpesa/webhook
 * Fortpesa posts signed events on every status change.
 * Verifies HMAC, then re-fetches the transaction before trusting state.
 */
router.post('/fortpesa/webhook', express.raw({ type: '*/*' }), async (req, res) => {
    try {
        const signature = req.headers['x-fortpesa-signature'];
        const timestamp = req.headers['x-fortpesa-timestamp'];
        const rawBody = req.body; // Buffer (express.raw)

        if (!fortpesa.verifyWebhookSignature(rawBody, signature, timestamp)) {
            return res.status(401).json({ error: 'Invalid webhook signature' });
        }

        let payload;
        try {
            payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
            return res.status(400).json({ error: 'Invalid JSON body' });
        }

        const { event, data } = payload || {};
        const uuid = data?.uuid;
        const status = FortpesaService.normalizeStatus(data?.status);

        if (!uuid) {
            return res.status(400).json({ error: 'Missing uuid in webhook payload' });
        }

        // Re-fetch transaction — trust only the GET result
        let tx;
        try {
            tx = await fortpesa.getTransaction(uuid);
        } catch (fetchErr) {
            console.error('[Fortpesa Webhook] Re-fetch failed:', fetchErr.message);
            // Still return 2xx so Fortpesa stops retrying; we can't do more now
            return res.status(200).json({ received: true });
        }

        const confirmedStatus = FortpesaService.normalizeStatus(tx.status);

        // Update slip log
        const slipLog = await SlipLog.findOne({ fortpesaUuid: uuid });
        if (slipLog) {
            const update = { fortpesaStatus: confirmedStatus };
            if (confirmedStatus === 'success') {
                update.status = 'paid';
                update.paid_at = new Date();
            } else if (confirmedStatus === 'failed' || confirmedStatus === 'cancelled' || confirmedStatus === 'expired') {
                update.status = 'abandoned';
            }
            await SlipLog.findByIdAndUpdate(slipLog._id, update).catch(() => {});
        }

        // Respond quickly — heavy work (fulfilment) should be a background job
        return res.status(200).json({ received: true, uuid, status: confirmedStatus });
    } catch (err) {
        console.error('[Fortpesa Webhook Error]', err.message);
        // Always 2xx to avoid unnecessary retries when we can't do anything
        return res.status(200).json({ received: true });
    }
});

module.exports = router;
