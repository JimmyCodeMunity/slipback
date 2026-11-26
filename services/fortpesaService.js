const axios = require('axios');
const crypto = require('crypto');

/**
 * Fortpesa M-Pesa API client.
 *
 * Base URL: https://fortpesa.co.ke/api/v1
 * Currency: KES only (whole integers, no minor units)
 *
 * Environment variables required:
 *   FORTPESA_API_KEY      — pb_live_… from dashboard (never hardcode)
 *   FORTPESA_CHANNEL_ID   — integer channel id from Channels page
 *   FORTPESA_WEBHOOK_SECRET — whsec_… for webhook HMAC verification
 */
const BASE_URL = 'https://fortpesa.co.ke/api/v1';

class FortpesaService {
    constructor() {
        this.apiKey = process.env.FORTPESA_API_KEY || "pb_live_lSHrz7o5uZpsfsap1WEKlQ7EKVy0MAG4B08n1XLA";
        this.channelId = "7eaafd6f-df53-454b-adee-8cb74f404637"
            ? parseInt(process.env.FORTPESA_CHANNEL_ID, 10)
            : null;
        this.webhookSecret = process.env.FORTPESA_WEBHOOK_SECRET || "whsec_duGxkxfQ7r6Oku0xdKQzgVe0mcKNXNhC";

        if (!this.apiKey) {
            console.warn('[Fortpesa] FORTPESA_API_KEY is not set — STK requests will fail.');
        }
        if (!this.channelId) {
            console.warn('[Fortpesa] FORTPESA_CHANNEL_ID is not set — STK requests will fail.');
        }

        this.client = axios.create({
            baseURL: BASE_URL,
            timeout: 30000,
            headers: {
                Authorization: `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json',
            },
        });
    }

    /**
     * Confirm prepaid wallet balance can cover platform fees.
     * GET /wallet/balance
     */
    async getWalletBalance() {
        const res = await this.client.get('/wallet/balance');
        return res.data.data; // { merchant_id, balance, currency }
    }

    /**
     * Send STK Push to customer's phone.
     * POST /payments/stk
     *
     * @param {number} amount      Whole KES integer (e.g. 150)
     * @param {string} phone       254XXXXXXXXX (12 digits, no +)
     * @param {number} channelId   Required integer channel id
     * @param {string} accountReference ≤ 12 chars
     * @param {string} description ≤ 13 chars
     * @param {string} idempotencyKey Optional, 8–128 chars [A-Za-z0-9._:-]
     * @returns {Object} Fortpesa transaction data { uuid, status, amount, platform_fee, phone, … }
     */
    async createStkPush({ amount, phone, channelId, accountReference, description, idempotencyKey }) {
        if (!this.apiKey) throw new Error('FORTPESA_API_KEY is not configured');
        if (!channelId) throw new Error('channel_id is required');

        const headers = {};
        if (idempotencyKey) {
            headers['Idempotency-Key'] = idempotencyKey;
        }

        const res = await this.client.post(
            '/payments/stk',
            {
                amount: Math.round(amount),
                phone,
                channel_id: channelId,
                account_reference: accountReference,
                description,
            },
            { headers }
        );
        return res.data.data;
    }

    /**
     * Fetch transaction status by UUID.
     * GET /transactions/{uuid}
     * Non-terminal rows are live-reconfirmed against the provider (rate-limited 10s).
     * Terminal rows served from DB.
     */
    async getTransaction(uuid) {
        const res = await this.client.get(`/transactions/${encodeURIComponent(uuid)}`);
        return res.data.data;
    }

    /**
     * Verify an incoming Fortpesa webhook HMAC signature.
     *
     * Steps (never skip):
     *  1. Use the RAW request body (do not re-serialize parsed JSON).
     *  2. Reject if |now - timestamp| > 300s.
     *  3. HMAC-SHA256 over "{timestamp}.{rawBody}" with webhook secret.
     *  4. Constant-time compare against X-Fortpesa-Signature hex digest.
     *
     * @param {Buffer|string} rawBody  Raw request body
     * @param {string} signature       X-Fortpesa-Signature header value, e.g. "sha256=abc…"
     * @param {string} timestamp       X-Fortpesa-Timestamp header value (unix seconds)
     * @returns {boolean} true if valid
     */
    verifyWebhookSignature(rawBody, signature, timestamp) {
        if (!this.webhookSecret) {
            console.error('[Fortpesa] FORTPESA_WEBHOOK_SECRET is not set');
            return false;
        }
        if (!signature || !timestamp) return false;

        // Replay window: 5 minutes
        const now = Math.floor(Date.now() / 1000);
        const ts = parseInt(timestamp, 10);
        if (isNaN(ts) || Math.abs(now - ts) > 300) {
            return false;
        }

        // Expected scheme: "sha256={hex}"
        const match = /^sha256=([0-9a-f]+)$/i.exec(signature);
        if (!match) return false;
        const expectedHex = match[1];

        const payload = `${ts}.${rawBody}`;
        const computed = crypto
            .createHmac('sha256', this.webhookSecret)
            .update(payload)
            .digest('hex');

        // Constant-time comparison
        return crypto.timingSafeEqual(
            Buffer.from(computed, 'hex'),
            Buffer.from(expectedHex, 'hex')
        );
    }

    /**
     * Map a raw Fortpesa status string to a canonical status.
     */
    static normalizeStatus(status) {
        const s = String(status || '').toLowerCase();
        if (s === 'success') return 'success';
        if (s === 'failed') return 'failed';
        if (s === 'cancelled') return 'cancelled';
        if (s === 'expired') return 'expired';
        if (s === 'pending') return 'pending';
        return s;
    }

    /**
     * Check whether a status is terminal.
     */
    static isTerminal(status) {
        return ['success', 'failed', 'cancelled', 'expired'].includes(
            FortpesaService.normalizeStatus(status)
        );
    }
}

module.exports = { FortpesaService };
