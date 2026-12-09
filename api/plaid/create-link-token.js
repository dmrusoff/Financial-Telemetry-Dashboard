import { callWithPlaidToken, getNewConnectionsClient } from './_client.js';

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        // Pick products based on the table being linked.
        // Do NOT request 'auth' because some issuers block credit cards when 'auth' is requested.
        const { table, access_token } = req.body || {};

        let linkRequest;
        if (access_token) {
            // Plaid Link Update Mode: re-authenticate or grant additional consent
            // on an existing Item without consuming a new connection slot.
            linkRequest = {
                user: { client_user_id: 'user-id' },
                client_name: 'Financial Telemetry Dashboard',
                access_token,
                country_codes: ['US'],
                language: 'en',
            };
            if (table !== 'investments') {
                linkRequest.additional_consented_products = ['liabilities'];
            }
        } else {
            let products;
            if (table === 'investments') {
                products = ['investments'];
            } else {
                products = ['transactions'];
            }

            linkRequest = {
                user: { client_user_id: 'user-id' },
                client_name: 'Financial Telemetry Dashboard',
                products,
                country_codes: ['US'],
                language: 'en',
            };
            if (table !== 'investments') {
                linkRequest.optional_products = ['liabilities'];
            }
        }

        if (process.env.PLAID_REDIRECT_URI) {
            linkRequest.redirect_uri = process.env.PLAID_REDIRECT_URI;
        }

        const response = access_token
            ? await callWithPlaidToken(access_token, (client) => client.linkTokenCreate(linkRequest))
            : await getNewConnectionsClient().linkTokenCreate(linkRequest);
        res.status(200).json(response.data);
    } catch (error) {
        console.error('Plaid Link Token Error:', error.response?.data || error.message);
        res.status(500).json({ error: error.response?.data || error.message });
    }
}
