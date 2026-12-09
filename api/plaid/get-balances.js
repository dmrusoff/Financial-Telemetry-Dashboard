import { callWithPlaidToken, getPlaidAccountLabel } from './_client.js';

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

    const { access_token, action, start_date, end_date, account_id } = req.body || {};

    try {
        if (action === 'get_transactions') {
            const txOptions = {
                include_original_description: true,
                count: 250,
            };
            if (account_id) {
                txOptions.account_ids = [account_id];
            }
            const txResponse = await callWithPlaidToken(access_token, (client) =>
                client.transactionsGet({
                    access_token,
                    start_date,
                    end_date,
                    options: txOptions,
                })
            );
            return res.status(200).json(txResponse.data);
        }

        const { response, liabilities, liabilitiesError } = await callWithPlaidToken(access_token, async (client) => {
            const balRes = await client.accountsBalanceGet({
                access_token,
            });

            let liab = null;
            let liabErr = null;
            const hasCreditAccount = (balRes.data?.accounts || []).some(a => a.type === 'credit');
            if (hasCreditAccount) {
                try {
                    const liabilitiesResponse = await client.liabilitiesGet({
                        access_token,
                    });
                    liab = liabilitiesResponse.data?.liabilities || null;
                } catch (liabErrObj) {
                    liabErr = liabErrObj.response?.data || { error_message: liabErrObj.message };
                    console.warn('Plaid Liabilities unavailable for item:', liabErr?.error_code || liabErrObj.message);
                }
            }

            return { response: balRes, liabilities: liab, liabilitiesError: liabErr };
        });

        res.status(200).json({
            ...response.data,
            liabilities,
            liabilitiesError,
            plaidAccount: getPlaidAccountLabel(access_token),
        });
    } catch (error) {
        console.error('Plaid Balance Error:', error.response?.data || error.message);
        res.status(500).json({
            error: error.response?.data || error.message,
            plaidAccount: getPlaidAccountLabel(access_token),
        });
    }
}
