import { callWithPlaidToken } from './_client.js';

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

    const { access_token } = req.body || {};
    if (!access_token) {
        return res.status(400).json({ error: 'access_token is required' });
    }

    try {
        const response = await callWithPlaidToken(access_token, (client) =>
            client.itemRemove({ access_token })
        );
        return res.status(200).json({
            removed: true,
            request_id: response.data?.request_id,
        });
    } catch (error) {
        const errData = error.response?.data;
        if (errData?.error_code === 'ITEM_NOT_FOUND') {
            return res.status(200).json({
                removed: true,
                alreadyRemoved: true,
            });
        }
        console.error('Plaid Item Remove Error:', errData || error.message);
        return res.status(500).json({ error: errData || error.message });
    }
}
