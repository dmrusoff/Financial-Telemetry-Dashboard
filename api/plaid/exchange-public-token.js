import { getNewConnectionsClient } from './_client.js';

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

    const { public_token } = req.body;

    try {
        const response = await getNewConnectionsClient().itemPublicTokenExchange({
            public_token,
        });
        res.status(200).json(response.data);
    } catch (error) {
        console.error('Plaid Exchange Token Error:', error.response?.data || error.message);
        res.status(500).json({ error: error.response?.data || error.message });
    }
}
