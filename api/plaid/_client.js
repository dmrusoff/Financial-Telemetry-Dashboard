import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';

function buildPlaidClient(clientId, secret) {
    if (!clientId || !secret) return null;
    const configuration = new Configuration({
        basePath: PlaidEnvironments[process.env.PLAID_ENV || 'sandbox'],
        baseOptions: {
            headers: {
                'PLAID-CLIENT-ID': clientId,
                'PLAID-SECRET': secret,
            },
        },
    });
    return new PlaidApi(configuration);
}

const primaryClientId = process.env.PLAID_CLIENT_ID_2 || process.env.PLAID_CLIENT_ID;
const primarySecret = process.env.PLAID_SECRET_2 || process.env.PLAID_SECRET;
const legacyClientId = process.env.PLAID_CLIENT_ID;
const legacySecret = process.env.PLAID_SECRET;

const primaryClient = buildPlaidClient(primaryClientId, primarySecret);
const legacyClient =
    legacyClientId &&
    legacySecret &&
    (legacyClientId !== primaryClientId || legacySecret !== primarySecret)
        ? buildPlaidClient(legacyClientId, legacySecret)
        : null;

// Cache which client owns a given access_token within a warm serverless instance.
const tokenClientCache = new Map();

/**
 * Returns the Plaid client used for all NEW Link connections and token exchanges.
 * Uses PLAID_CLIENT_ID_2 / PLAID_SECRET_2 when configured, falling back to PLAID_CLIENT_ID / PLAID_SECRET.
 */
export function getNewConnectionsClient() {
    if (!primaryClient) {
        throw new Error('Plaid credentials are not configured (PLAID_CLIENT_ID / PLAID_SECRET).');
    }
    return primaryClient;
}

function isWrongClientError(err) {
    const code = err?.response?.data?.error_code;
    return code === 'INVALID_ACCESS_TOKEN' || code === 'INVALID_INPUT';
}

/**
 * Executes a Plaid API callback with the client that owns `accessToken`.
 * Tries the new Plaid account first, and falls back to the legacy Plaid account
 * if the token belongs to the old client_id.
 */
export async function callWithPlaidToken(accessToken, fn) {
    const primary = getNewConnectionsClient();
    if (!legacyClient || !accessToken) {
        return fn(primary);
    }

    const cached = tokenClientCache.get(accessToken);
    if (cached === 'legacy') {
        return fn(legacyClient);
    }
    if (cached === 'primary') {
        return fn(primary);
    }

    try {
        const result = await fn(primary);
        tokenClientCache.set(accessToken, 'primary');
        return result;
    } catch (err) {
        if (isWrongClientError(err)) {
            try {
                const result = await fn(legacyClient);
                tokenClientCache.set(accessToken, 'legacy');
                return result;
            } catch (legacyErr) {
                if (!isWrongClientError(legacyErr)) {
                    tokenClientCache.set(accessToken, 'legacy');
                }
                throw legacyErr;
            }
        }
        if (err?.response?.data?.error_code) {
            tokenClientCache.set(accessToken, 'primary');
        }
        throw err;
    }
}

/**
 * Returns 'account_1' (legacy PLAID_CLIENT_ID), 'account_2' (PLAID_CLIENT_ID_2),
 * or null if ownership has not been resolved for `accessToken`.
 */
export function getPlaidAccountLabel(accessToken) {
    const cached = accessToken ? tokenClientCache.get(accessToken) : null;
    if (cached === 'legacy') return 'account_1';
    if (cached === 'primary') return 'account_2';
    if (!legacyClient) {
        return process.env.PLAID_CLIENT_ID_2 ? 'account_2' : 'account_1';
    }
    return null;
}
