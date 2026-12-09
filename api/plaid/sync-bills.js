import { createClient } from '@supabase/supabase-js';
import { callWithPlaidToken } from './_client.js';

function getSupabaseClient(req) {
    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
    const supabaseKey = serviceRoleKey || anonKey;
    if (!supabaseUrl || !supabaseKey) {
        throw new Error('Missing Supabase environment variables');
    }
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    if (!serviceRoleKey && authHeader) {
        return createClient(supabaseUrl, supabaseKey, {
            global: {
                headers: {
                    Authorization: authHeader,
                },
            },
        });
    }
    return createClient(supabaseUrl, supabaseKey);
}

// Format Date as YYYY-MM-DD in Eastern Time
function toETDateString(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);
    const y = parts.find(p => p.type === 'year')?.value;
    const m = parts.find(p => p.type === 'month')?.value;
    const d = parts.find(p => p.type === 'day')?.value;
    return `${y}-${m}-${d}`;
}

function daysBetween(dateStrA, dateStrB) {
    const a = new Date(`${dateStrA}T00:00:00Z`).getTime();
    const b = new Date(`${dateStrB}T00:00:00Z`).getTime();
    return Math.round((a - b) / (1000 * 60 * 60 * 24));
}

function isCheckingBillSource(source, bankingRows = []) {
    const s = String(source || '').trim().toLowerCase();
    if (!s) return false;
    if (s === 'checking' || s.includes('checking')) return true;
    if (s === 'bofa' || s === 'bank of america') return true;
    return (bankingRows || []).some(acc => {
        const bank = String(acc?.bank || '').trim().toLowerCase();
        const name = String(acc?.name || '').trim().toLowerCase();
        const combined = [bank, name].filter(Boolean).join(' ');
        return (bank && s === bank) || (name && s === name) || (combined && s === combined);
    });
}

function defaultCardMatchPattern(card, primaryBankName = '') {
    const issuer = (card.issuer || '').trim();
    const name = (card.name || '').trim();
    if (primaryBankName && issuer.toLowerCase() === primaryBankName.toLowerCase()) {
        return name || issuer;
    }
    if (issuer && name && issuer.toLowerCase() !== name.toLowerCase()) {
        return `${issuer}, ${name}`;
    }
    return name || issuer;
}

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function transactionMatchesPattern(tx, patternStr, defaultPatternStr) {
    const combinedPattern = [patternStr, defaultPatternStr]
        .filter(Boolean)
        .join(', ');
    if (!combinedPattern) return false;
    const haystacks = [
        tx.name || '',
        tx.merchant_name || '',
        tx.original_description || '',
    ].map(s => s.toLowerCase());

    const keywords = combinedPattern
        .split(',')
        .map(k => k.trim().toLowerCase())
        .filter(Boolean);

    if (keywords.length === 0) return false;

    return keywords.some(kw => {
        const regex = new RegExp(`(^|[^a-zA-Z0-9])${escapeRegex(kw)}([^a-zA-Z0-9]|$)`, 'i');
        return haystacks.some(h => regex.test(h));
    });
}

function isDateValidForItem(txDate, item, currentMonthPrefix) {
    const freq = (item.frequency || 'Monthly').toLowerCase();

    // Yearly or Biannual bills: require transaction date within ±20 days of due_date
    if (freq === 'yearly' || freq === 'biannual') {
        if (!item.due_date) return false;
        const diff = Math.abs(daysBetween(txDate, item.due_date));
        return diff <= 20;
    }

    // Monthly / Weekly bills and Credit Cards:
    if (txDate.startsWith(currentMonthPrefix)) {
        return true;
    }

    // Allow up to 4 days before due_date if due_date is in the first 5 days of the current month
    if (item.due_date && item.due_date.startsWith(currentMonthPrefix)) {
        const dueDay = parseInt(item.due_date.split('-')[2], 10);
        if (dueDay <= 5) {
            const diff = daysBetween(item.due_date, txDate);
            if (diff >= 0 && diff <= 4) {
                return true;
            }
        }
    }

    return false;
}

function closestAmountDistance(item, txAmount) {
    if (item.itemType === 'card') {
        const due = Number(item.payment_due) || 0;
        const bal = Number(item.current_balance) || 0;
        const candidates = [due, bal].filter(v => v > 0);
        if (candidates.length === 0) return Math.abs(txAmount);
        return Math.min(...candidates.map(c => Math.abs(c - txAmount)));
    }
    return Math.abs((Number(item.amount) || 0) - txAmount);
}

function addDaysToDateStr(dateStr, days) {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function getMonthOffsetPrefix(monthPrefix, offsetMonths) {
    const [y, m] = monthPrefix.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + offsetMonths, 1));
    return d.toISOString().slice(0, 7);
}

function isMissingRelationOrColumnError(err) {
    if (!err) return false;
    const code = String(err.code || '');
    if (code === '42P01' || code === '42703' || code === 'PGRST204' || code === 'PGRST205') {
        return true;
    }
    const msg = String(err.message || err.details || err.hint || '');
    return /does not exist|Could not find the (?:table|column)|schema cache/i.test(msg);
}

async function fetchPaymentRecordsSafe(supabase, sinceMonthPrefix) {
    try {
        let query = supabase
            .from('payment_records')
            .select('*')
            .order('paid_date', { ascending: false, nullsFirst: false })
            .order('created_at', { ascending: false });

        if (sinceMonthPrefix) {
            query = query.gte('billing_month', sinceMonthPrefix);
        }

        const { data, error } = await query;
        if (error) {
            if (isMissingRelationOrColumnError(error)) {
                return { records: [], available: false };
            }
            console.warn('Error fetching payment_records in cron:', error.message || error);
            return { records: [], available: false };
        }
        return {
            records: (data || []).map(r => ({
                ...r,
                amount_paid: Number(r.amount_paid ?? 0),
                pending: Boolean(r.pending),
            })),
            available: true,
        };
    } catch {
        return { records: [], available: false };
    }
}

async function upgradePendingPaymentRecordSafe(supabase, pendingTxId, updates) {
    if (!pendingTxId) return false;
    try {
        const { data: existing, error: findErr } = await supabase
            .from('payment_records')
            .select('id')
            .eq('plaid_transaction_id', pendingTxId)
            .maybeSingle();

        if (findErr || !existing) return false;

        const { error: updErr } = await supabase
            .from('payment_records')
            .update({
                plaid_transaction_id: updates.plaid_transaction_id,
                plaid_pending_transaction_id: pendingTxId,
                amount_paid: updates.amount_paid,
                paid_date: updates.paid_date,
                pending: updates.pending,
                updated_at: new Date().toISOString(),
            })
            .eq('id', existing.id);

        return !updErr;
    } catch {
        return false;
    }
}

async function upsertPaymentRecordSafe(supabase, record) {
    try {
        if (record.plaid_pending_transaction_id) {
            const { data: pendingRow, error: pendingFindErr } = await supabase
                .from('payment_records')
                .select('*')
                .eq('plaid_transaction_id', record.plaid_pending_transaction_id)
                .maybeSingle();

            if (pendingFindErr && isMissingRelationOrColumnError(pendingFindErr)) {
                return false;
            }
            if (pendingRow?.id) {
                const { error: updErr } = await supabase
                    .from('payment_records')
                    .update({
                        amount_paid: record.amount_paid,
                        paid_date: record.paid_date,
                        pending: record.pending,
                        plaid_transaction_id: record.plaid_transaction_id || pendingRow.plaid_transaction_id,
                        plaid_pending_transaction_id: record.plaid_pending_transaction_id,
                        for_due_date: record.for_due_date ?? pendingRow.for_due_date,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', pendingRow.id);
                return !updErr;
            }
        }

        if (record.source === 'plaid_liability') {
            const { data: existingMonthRow, error: existingErr } = await supabase
                .from('payment_records')
                .select('id, source')
                .eq('item_type', record.item_type)
                .eq('item_id', record.item_id)
                .eq('billing_month', record.billing_month)
                .maybeSingle();

            if (existingErr && isMissingRelationOrColumnError(existingErr)) {
                return false;
            }
            if (existingMonthRow?.source === 'bank_tx' || existingMonthRow?.source === 'bofa_tx') {
                return true;
            }
        }

        const { error } = await supabase
            .from('payment_records')
            .upsert(
                { ...record, updated_at: new Date().toISOString() },
                { onConflict: 'item_type,item_id,billing_month' }
            );

        if (error) {
            if (isMissingRelationOrColumnError(error)) return false;
            console.warn('Error upserting payment_record in cron:', error.message || error);
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

function resolvePaymentBillingMonth(item, txDate, currentMonthPrefix) {
    if (item.itemType === 'bill') {
        const freq = (item.frequency || 'Monthly').toLowerCase();
        if (freq === 'yearly' || freq === 'biannual') {
            if (item.due_date && Math.abs(daysBetween(txDate, item.due_date)) <= 20) {
                return { billingMonth: item.due_date.slice(0, 7), forDueDate: item.due_date };
            }
            return { billingMonth: txDate.slice(0, 7), forDueDate: item.due_date || null };
        }
        if (item.due_date) {
            const diff = daysBetween(item.due_date, txDate);
            const sameMonth = item.due_date.slice(0, 7) === txDate.slice(0, 7);
            const dueDay = parseInt(item.due_date.split('-')[2], 10);
            const earlyForFirstFiveDays =
                item.due_date.startsWith(currentMonthPrefix) &&
                dueDay <= 5 &&
                diff >= 0 &&
                diff <= 4;
            if (sameMonth || earlyForFirstFiveDays) {
                return { billingMonth: item.due_date.slice(0, 7), forDueDate: item.due_date };
            }
        }
        return {
            billingMonth: txDate.slice(0, 7),
            forDueDate: null,
        };
    }

    if (item.last_statement_issue_date) {
        if (txDate >= item.last_statement_issue_date && item.due_date) {
            return { billingMonth: item.due_date.slice(0, 7), forDueDate: item.due_date };
        }
        return { billingMonth: txDate.slice(0, 7), forDueDate: null };
    }

    if (item.due_date) {
        const diff = daysBetween(item.due_date, txDate);
        if (item.due_date.slice(0, 7) === txDate.slice(0, 7) || (diff >= 0 && diff <= 10)) {
            return { billingMonth: item.due_date.slice(0, 7), forDueDate: item.due_date };
        }
    }

    return {
        billingMonth: txDate.startsWith(currentMonthPrefix) ? currentMonthPrefix : txDate.slice(0, 7),
        forDueDate: null,
    };
}

function findPaymentRecord(records, itemType, itemId, billingMonth) {
    if (!itemId || !billingMonth) return undefined;
    return records.find(
        r => r.item_type === itemType && r.item_id === itemId && r.billing_month === billingMonth
    );
}

function getBillTargetMonth(bill, currentMonthPrefix) {
    const freq = (bill.frequency || 'Monthly').toLowerCase();
    if ((freq === 'yearly' || freq === 'biannual') && bill.due_date) {
        return bill.due_date.slice(0, 7);
    }
    return currentMonthPrefix;
}

function isBillSatisfied(bill, targetMonth, records, recordsAvailable) {
    if (findPaymentRecord(records, 'bill', bill.id, targetMonth)) return true;
    if (!recordsAvailable || records.length === 0) return Boolean(bill.paid);
    const freq = (bill.frequency || 'Monthly').toLowerCase();
    if ((freq === 'yearly' || freq === 'biannual') && bill.paid) return true;
    return false;
}

/**
 * Triggers an on-demand Plaid transactionsRefresh (best-effort) and fetches
 * all matching transactions across pages via transactionsGet.
 */
async function fetchCheckingTransactions(accessToken, accountId, startDate, endDate, shouldRefresh = true) {
    if (shouldRefresh) {
        try {
            await callWithPlaidToken(accessToken, (client) =>
                client.transactionsRefresh({ access_token: accessToken })
            );
            await new Promise((resolve) => setTimeout(resolve, 2500));
        } catch (refreshErr) {
            console.warn(
                'Plaid transactionsRefresh skipped/failed:',
                refreshErr?.response?.data || refreshErr?.message || refreshErr
            );
        }
    }

    const baseOptions = {
        include_original_description: true,
        count: 250,
    };
    if (accountId) {
        baseOptions.account_ids = [accountId];
    }

    let allTransactions = [];
    let accounts = [];
    let totalTransactions = 0;
    let offset = 0;

    do {
        const pageOptions = { ...baseOptions, offset };
        const plaidResponse = await callWithPlaidToken(accessToken, (client) =>
            client.transactionsGet({
                access_token: accessToken,
                start_date: startDate,
                end_date: endDate,
                options: pageOptions,
            })
        );
        const data = plaidResponse.data || {};
        if (accounts.length === 0 && Array.isArray(data.accounts)) {
            accounts = data.accounts;
        }
        const batch = Array.isArray(data.transactions) ? data.transactions : [];
        allTransactions = allTransactions.concat(batch);
        totalTransactions = Number(data.total_transactions || allTransactions.length);
        offset += batch.length;
        if (batch.length === 0) break;
    } while (allTransactions.length < totalTransactions);

    return {
        transactions: allTransactions,
        accounts,
        total_transactions: totalTransactions,
    };
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        if (req.method === 'POST' && req.body?.action === 'get_transactions') {
            const { access_token, account_id, start_date, end_date, refresh } = req.body;
            const data = await fetchCheckingTransactions(
                access_token,
                account_id,
                start_date,
                end_date,
                refresh !== false
            );
            return res.status(200).json(data);
        }

        const supabase = getSupabaseClient(req);

        // Discover user_id and saved mappings from dashboard_metadata
        const { data: metaRows } = await supabase
            .from('dashboard_metadata')
            .select('*');

        const defaultUserId = metaRows?.find(r => r.user_id)?.user_id || null;
        const mappingsRow = metaRows?.find(r => r.key === 'checking_bill_mappings');
        const consumedTxRow = metaRows?.find(r => r.key === 'checking_matched_tx_ids');
        const syncConfigRow = metaRows?.find(r => r.key === 'plaid_sync_config');
        const paymentModesRow = metaRows?.find(r => r.key === 'credit_card_payment_modes');

        let paymentModes = {};
        if (paymentModesRow?.value) {
            try {
                paymentModes = JSON.parse(paymentModesRow.value) || {};
            } catch {
                paymentModes = {};
            }
        }

        let syncConfig = {
            autoSyncBills: true,
            autoSyncBalances: true,
            syncTime: '07:00',
            bankingBalanceMode: 'available',
            lastSyncAt: null,
            lastAutoRunDate: null,
        };
        if (syncConfigRow?.value) {
            try {
                syncConfig = { ...syncConfig, ...JSON.parse(syncConfigRow.value) };
            } catch {
                // Keep defaults
            }
        }

        const isCronGet = req.method === 'GET' && req.query?.force !== 'true';
        if (isCronGet && !syncConfig.autoSyncBills && !syncConfig.autoSyncBalances) {
            return res.status(200).json({
                status: 'disabled',
                message: 'Auto-sync is disabled in Admin configuration.',
            });
        }

        let savedMappings = {};
        if (mappingsRow?.value) {
            try {
                savedMappings = JSON.parse(mappingsRow.value);
            } catch {
                savedMappings = {};
            }
        }

        let consumedTxIds = [];
        if (consumedTxRow?.value) {
            try {
                consumedTxIds = JSON.parse(consumedTxRow.value);
            } catch {
                consumedTxIds = [];
            }
        }

        // 1. Find the primary Plaid-linked checking account in `banking`
        const { data: bankingRows, error: bankErr } = await supabase
            .from('banking')
            .select('*')
            .not('plaid_access_token', 'is', null)
            .order('sort_order', { ascending: true });

        if (bankErr) throw bankErr;

        const primaryCheckingAccount =
            (bankingRows || []).find(b => /checking/i.test(b.name || '')) ||
            (bankingRows || [])[0];

        // Fetch bills, credit cards, and investments
        const [{ data: allBills, error: billsErr }, { data: creditCards, error: cardsErr }, { data: investments }] = await Promise.all([
            supabase.from('bills').select('*').order('sort_order', { ascending: true }),
            supabase.from('credit_cards').select('*').order('sort_order', { ascending: true }),
            supabase.from('investments').select('*').not('plaid_access_token', 'is', null),
        ]);

        if (billsErr) throw billsErr;
        if (cardsErr) throw cardsErr;

        const checkingBills = (allBills || []).filter(b => isCheckingBillSource(b.source, bankingRows));

        const syncedAtIso = new Date().toISOString();
        const todayStr = toETDateString(new Date());
        const currentMonthPrefix = todayStr.slice(0, 7);
        const prevMonthPrefix = getMonthOffsetPrefix(currentMonthPrefix, -1);

        const paymentRecordsRes = await fetchPaymentRecordsSafe(supabase, prevMonthPrefix);
        let paymentRecords = paymentRecordsRes.records;
        const recordsAvailable = paymentRecordsRes.available;
        let mutableCreditCards = creditCards || [];

        // Sync Plaid account balances if enabled
        if (syncConfig.autoSyncBalances !== false) {
            try {
                const allToSync = [
                    ...(bankingRows || []).map(a => ({ ...a, table: 'banking' })),
                    ...(mutableCreditCards || []).filter(c => c.plaid_access_token).map(c => ({ ...c, table: 'credit_cards' })),
                    ...(investments || []).map(i => ({ ...i, table: 'investments' })),
                ];
                const uniqueTokens = Array.from(new Set(allToSync.map(a => a.plaid_access_token).filter(Boolean)));
                const useAvailable = syncConfig.bankingBalanceMode !== 'current';

                for (const token of uniqueTokens) {
                    const { balRes, creditLiabilities } = await callWithPlaidToken(token, async (client) => {
                        const balRes = await client.accountsBalanceGet({ access_token: token });
                        let creditLiabilities = [];
                        const hasCreditAccount = (balRes.data.accounts || []).some(a => a.type === 'credit');
                        if (hasCreditAccount) {
                            try {
                                const liabRes = await client.liabilitiesGet({ access_token: token });
                                creditLiabilities = liabRes.data?.liabilities?.credit || [];
                            } catch (liabErr) {
                                console.warn('Plaid Liabilities unavailable in cron:', liabErr.response?.data?.error_code || liabErr.message);
                            }
                        }
                        return { balRes, creditLiabilities };
                    });

                    for (const plaidAcc of balRes.data.accounts || []) {
                        const localAcc = allToSync.find(a => a.plaid_account_id === plaidAcc.account_id);
                        if (localAcc) {
                            const updateData = { last_plaid_sync: syncedAtIso };
                            if (localAcc.table === 'banking') {
                                updateData.balance = useAvailable
                                    ? (plaidAcc.balances?.available ?? plaidAcc.balances?.current ?? 0)
                                    : (plaidAcc.balances?.current ?? plaidAcc.balances?.available ?? 0);
                            } else if (localAcc.table === 'investments') {
                                updateData.balance = plaidAcc.balances?.current ?? 0;
                            } else {
                                const currentBal = Number(plaidAcc.balances?.current ?? 0);
                                updateData.current_balance = currentBal;
                                const creditLiability = creditLiabilities.find(
                                    l => l.account_id === plaidAcc.account_id
                                );
                                if (creditLiability) {
                                    const paymentMode = paymentModes[localAcc.id] || 'statement';
                                    const statementDate = creditLiability.last_statement_issue_date || null;
                                    const nextDueDate = creditLiability.next_payment_due_date || null;
                                    const lastPaymentAmount = Number(creditLiability.last_payment_amount ?? 0);
                                    const lastPaymentDate = creditLiability.last_payment_date || null;
                                    const lastStatement = Number(creditLiability.last_statement_balance ?? 0);
                                    const minimumPayment = Number(creditLiability.minimum_payment_amount ?? 0);

                                    const isFullyPaidByBank =
                                        creditLiability.minimum_payment_amount !== null &&
                                        creditLiability.minimum_payment_amount !== undefined &&
                                        minimumPayment === 0;

                                    const isPaidAfterStatement = Boolean(
                                        lastPaymentDate &&
                                        statementDate &&
                                        lastPaymentDate >= statementDate &&
                                        lastPaymentAmount >= lastStatement
                                    );

                                    let isStatementSatisfied = false;

                                    if (currentBal <= 0) {
                                        updateData.payment_due = 0;
                                        isStatementSatisfied = true;
                                    } else if (paymentMode === 'statement') {
                                        if (
                                            creditLiability.last_statement_balance !== null &&
                                            creditLiability.last_statement_balance !== undefined
                                        ) {
                                            if (isFullyPaidByBank || isPaidAfterStatement) {
                                                updateData.payment_due = 0;
                                                isStatementSatisfied = true;
                                            } else if (lastPaymentDate && statementDate && lastPaymentDate >= statementDate && lastPaymentAmount > 0) {
                                                const remainingStatement = Math.max(0, lastStatement - lastPaymentAmount);
                                                updateData.payment_due = Math.max(0, Math.min(remainingStatement, currentBal));
                                                isStatementSatisfied = updateData.payment_due === 0;
                                            } else {
                                                updateData.payment_due = Math.max(0, Math.min(lastStatement, currentBal));
                                                isStatementSatisfied = updateData.payment_due === 0;
                                            }
                                        }
                                    } else if (paymentMode === 'minimum') {
                                        if (
                                            creditLiability.minimum_payment_amount !== null &&
                                            creditLiability.minimum_payment_amount !== undefined
                                        ) {
                                            updateData.payment_due = Math.max(0, Math.min(minimumPayment, currentBal));
                                            isStatementSatisfied = updateData.payment_due === 0;
                                        }
                                    } else if (paymentMode === 'manual') {
                                        isStatementSatisfied = isFullyPaidByBank || isPaidAfterStatement;
                                    }

                                    if (nextDueDate) {
                                        updateData.due_date = nextDueDate;
                                    }
                                    if (statementDate) {
                                        updateData.last_statement_issue_date = statementDate;
                                    }

                                    const effectiveDueDate = nextDueDate || localAcc.due_date || null;
                                    const activeCycleMonth = effectiveDueDate ? effectiveDueDate.slice(0, 7) : null;
                                    const existingCycleRecord = activeCycleMonth
                                        ? findPaymentRecord(paymentRecords, 'card', localAcc.id, activeCycleMonth)
                                        : undefined;

                                    updateData.paid = Boolean(isStatementSatisfied || existingCycleRecord);

                                    if (recordsAvailable && lastPaymentDate && lastPaymentAmount > 0) {
                                        const paidBelongsToActiveCycle = Boolean(
                                            statementDate && lastPaymentDate >= statementDate && nextDueDate
                                        );
                                        const paidMonth = paidBelongsToActiveCycle && nextDueDate
                                            ? nextDueDate.slice(0, 7)
                                            : lastPaymentDate.slice(0, 7);
                                        const forDueDate = paidBelongsToActiveCycle ? nextDueDate : null;

                                        await upsertPaymentRecordSafe(supabase, {
                                            item_type: 'card',
                                            item_id: localAcc.id,
                                            billing_month: paidMonth,
                                            for_due_date: forDueDate,
                                            amount_paid: lastPaymentAmount,
                                            paid_date: lastPaymentDate,
                                            pending: false,
                                            source: 'plaid_liability',
                                        });
                                    }
                                } else if (currentBal <= 0) {
                                    updateData.payment_due = 0;
                                    updateData.paid = true;
                                }
                            }
                            const { error: updErr } = await supabase
                                .from(localAcc.table)
                                .update(updateData)
                                .eq('id', localAcc.id);

                            if (updErr && updateData.last_statement_issue_date !== undefined && isMissingRelationOrColumnError(updErr)) {
                                const { last_statement_issue_date: _ignored, ...fallbackData } = updateData;
                                await supabase.from(localAcc.table).update(fallbackData).eq('id', localAcc.id);
                            }
                        }
                    }
                }

                // Refresh credit cards & payment records after balance/liability sync so checking matching sees latest cycles
                const [{ data: refreshedCards }, refreshedPR] = await Promise.all([
                    supabase.from('credit_cards').select('*').order('sort_order', { ascending: true }),
                    fetchPaymentRecordsSafe(supabase, prevMonthPrefix),
                ]);
                if (refreshedCards) mutableCreditCards = refreshedCards;
                paymentRecords = refreshedPR.records;
            } catch (balErr) {
                console.error('Error syncing Plaid balances in cron:', balErr.response?.data || balErr.message);
            }
        }

        if (isCronGet && !syncConfig.autoSyncBills) {
            if (defaultUserId) {
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: defaultUserId,
                        key: 'plaid_sync_config',
                        value: JSON.stringify({
                            ...syncConfig,
                            lastSyncAt: syncedAtIso,
                            lastAutoRunDate: todayStr,
                        }),
                        updated_at: syncedAtIso,
                    },
                    { onConflict: 'user_id,key' }
                );
            }
            return res.status(200).json({
                status: 'ok',
                syncedAt: syncedAtIso,
                message: 'Synced Plaid account balances (checking bill auto-sync disabled).',
                matched: [],
                unmatchedTransactions: [],
            });
        }

        for (const bill of checkingBills) {
            if (bill.plaid_match && !savedMappings[bill.id]) {
                savedMappings[bill.id] = bill.plaid_match;
            }
        }
        for (const card of mutableCreditCards || []) {
            if (card.plaid_match && !savedMappings[card.id]) {
                savedMappings[card.id] = card.plaid_match;
            }
        }

        if (!primaryCheckingAccount || !primaryCheckingAccount.plaid_access_token) {
            return res.status(200).json({
                status: 'no_linked_account',
                message: 'No Plaid-linked checking account found in the Banking table. Please link your Checking account with Plaid first.',
                matched: [],
                unmatchedTransactions: [],
                unpaidCheckingBills: checkingBills.filter(b => !b.paid),
                unpaidCreditCards: (mutableCreditCards || []).filter(c => !c.paid),
                mappings: savedMappings,
            });
        }

        // 2. Compute date range for Plaid transactionsGet (at least 14 days back, or 5 days before 1st of month, plus +3d forward buffer)
        const [yearNum, monthNum] = currentMonthPrefix.split('-').map(Number);

        const lookbackStart = new Date(Date.UTC(yearNum, monthNum - 1, 1));
        lookbackStart.setUTCDate(lookbackStart.getUTCDate() - 5);
        const monthLookbackStr = lookbackStart.toISOString().slice(0, 10);
        const twoWeeksAgoStr = addDaysToDateStr(todayStr, -14);
        const startDateStr = monthLookbackStr < twoWeeksAgoStr ? monthLookbackStr : twoWeeksAgoStr;
        const queryEndDateStr = addDaysToDateStr(todayStr, 3);

        const plaidData = await fetchCheckingTransactions(
            primaryCheckingAccount.plaid_access_token,
            primaryCheckingAccount.plaid_account_id || undefined,
            startDateStr,
            queryEndDateStr,
            true
        );

        const rawTransactions = plaidData.transactions || [];
        const outflowTransactions = rawTransactions.filter(tx => tx.amount > 0);

        const matched = [];
        const matchedTxIdsThisRun = new Set();

        const candidateTxs = [...outflowTransactions].sort((a, b) =>
            (b.date || '').localeCompare(a.date || '')
        );

        // Upgrade any pending payment_records whose pending transaction just posted
        if (recordsAvailable) {
            for (const tx of candidateTxs) {
                if (!tx.pending && tx.pending_transaction_id) {
                    const pendingMatch = paymentRecords.find(r => r.plaid_transaction_id === tx.pending_transaction_id);
                    if (pendingMatch) {
                        const txDate = tx.authorized_date || tx.date;
                        const newAmount = Math.abs(Number(tx.amount));
                        const upgraded = await upgradePendingPaymentRecordSafe(supabase, tx.pending_transaction_id, {
                            plaid_transaction_id: tx.transaction_id,
                            amount_paid: newAmount,
                            paid_date: txDate,
                            pending: false,
                        });
                        if (upgraded) {
                            pendingMatch.plaid_transaction_id = tx.transaction_id;
                            pendingMatch.plaid_pending_transaction_id = tx.pending_transaction_id;
                            pendingMatch.amount_paid = newAmount;
                            pendingMatch.paid_date = txDate;
                            pendingMatch.pending = false;
                            matchedTxIdsThisRun.add(tx.transaction_id);
                            if (!consumedTxIds.includes(tx.transaction_id)) {
                                consumedTxIds.push(tx.transaction_id);
                            }
                        }
                    }
                }
            }
        }

        const primaryBankName = primaryCheckingAccount.bank || '';

        const allItems = [
            ...checkingBills.map(b => ({
                ...b,
                itemType: 'bill',
                defaultPattern: b.name,
            })),
            ...(mutableCreditCards || []).map(c => ({
                ...c,
                itemType: 'card',
                defaultPattern: defaultCardMatchPattern(c, primaryBankName),
            })),
        ];

        const isItemSatisfiedForReservation = (item) => {
            if (item.itemType === 'bill') {
                return isBillSatisfied(item, getBillTargetMonth(item, currentMonthPrefix), paymentRecords, recordsAvailable);
            }
            const hasCurrentRecord = Boolean(findPaymentRecord(paymentRecords, 'card', item.id, currentMonthPrefix));
            return recordsAvailable ? (hasCurrentRecord || item.paid) : item.paid;
        };

        const isItemEligibleForNewMatch = (item) => {
            if (item.itemType === 'bill') {
                return !isBillSatisfied(item, getBillTargetMonth(item, currentMonthPrefix), paymentRecords, recordsAvailable);
            }
            if (!recordsAvailable) return !item.paid;
            const hasCurrentRecord = Boolean(findPaymentRecord(paymentRecords, 'card', item.id, currentMonthPrefix));
            const activeCycleMonth = item.due_date ? item.due_date.slice(0, 7) : null;
            const hasActiveRecord = Boolean(
                activeCycleMonth && findPaymentRecord(paymentRecords, 'card', item.id, activeCycleMonth)
            );
            const isActiveCyclePaid = Boolean(item.paid || hasActiveRecord);
            return !hasCurrentRecord || !isActiveCyclePaid;
        };

        const paidItems = allItems.filter(isItemSatisfiedForReservation);
        const eligibleItems = allItems.filter(isItemEligibleForNewMatch);

        // 1. Reserve at most ONE transaction per already-paid item (closest amount match)
        const existingMatches = [];
        for (const paidItem of paidItems) {
            const pattern = savedMappings[paidItem.id] || paidItem.plaid_match || paidItem.defaultPattern;
            const validTxsForPaidItem = candidateTxs.filter(tx => {
                if (matchedTxIdsThisRun.has(tx.transaction_id)) return false;
                const txDate = tx.authorized_date || tx.date;
                return (
                    isDateValidForItem(txDate, paidItem, currentMonthPrefix) &&
                    transactionMatchesPattern(tx, pattern, paidItem.defaultPattern)
                );
            });

            if (validTxsForPaidItem.length > 0) {
                const alreadyConsumed = validTxsForPaidItem.find(
                    tx =>
                        consumedTxIds.includes(tx.transaction_id) ||
                        (tx.pending_transaction_id && consumedTxIds.includes(tx.pending_transaction_id))
                );
                let chosenTx = alreadyConsumed;
                if (!chosenTx) {
                    validTxsForPaidItem.sort(
                        (a, b) => closestAmountDistance(paidItem, a.amount) - closestAmountDistance(paidItem, b.amount)
                    );
                    chosenTx = validTxsForPaidItem[0];
                }

                matchedTxIdsThisRun.add(chosenTx.transaction_id);
                if (!consumedTxIds.includes(chosenTx.transaction_id)) {
                    consumedTxIds.push(chosenTx.transaction_id);
                }
                if (chosenTx.pending_transaction_id && !consumedTxIds.includes(chosenTx.pending_transaction_id)) {
                    consumedTxIds.push(chosenTx.pending_transaction_id);
                }

                const itemName = paidItem.itemType === 'card'
                    ? `${paidItem.issuer} - ${paidItem.name}`
                    : paidItem.name;

                existingMatches.push({
                    item_type: paidItem.itemType,
                    bill_id: paidItem.id,
                    bill_name: itemName,
                    bill_category: paidItem.itemType === 'card' ? 'Credit Card' : paidItem.category,
                    amount: Math.abs(Number(chosenTx.amount)),
                    transaction_id: chosenTx.transaction_id,
                    transaction_name: chosenTx.name,
                    merchant_name: chosenTx.merchant_name || null,
                    transaction_date: chosenTx.date,
                    pending: Boolean(chosenTx.pending),
                    already_paid: true,
                });
            }
        }

        // 3. Match remaining transactions against eligible UNPAID checking bills & Credit Cards
        const newlyPaidIds = new Set();
        const newlyPaidCycleKeys = new Set();

        for (const tx of candidateTxs) {
            if (matchedTxIdsThisRun.has(tx.transaction_id)) continue;
            if (consumedTxIds.includes(tx.transaction_id)) continue;
            if (tx.pending_transaction_id && consumedTxIds.includes(tx.pending_transaction_id)) continue;

            const txDate = tx.authorized_date || tx.date;

            const matchingItems = eligibleItems.filter(item => {
                if (!isDateValidForItem(txDate, item, currentMonthPrefix)) return false;
                const pattern = savedMappings[item.id] || item.plaid_match || item.defaultPattern;
                if (!transactionMatchesPattern(tx, pattern, item.defaultPattern)) return false;

                const { billingMonth } = resolvePaymentBillingMonth(item, txDate, currentMonthPrefix);
                const cycleKey = `${item.itemType}:${item.id}:${billingMonth}`;
                if (newlyPaidCycleKeys.has(cycleKey)) return false;

                if (recordsAvailable) {
                    if (findPaymentRecord(paymentRecords, item.itemType, item.id, billingMonth)) {
                        return false;
                    }
                } else if (newlyPaidIds.has(item.id) || item.paid) {
                    return false;
                }
                return true;
            });

            if (matchingItems.length > 0) {
                matchingItems.sort(
                    (a, b) => closestAmountDistance(a, tx.amount) - closestAmountDistance(b, tx.amount)
                );

                const target = matchingItems[0];
                const newAmount = Math.abs(Number(tx.amount));
                const { billingMonth, forDueDate } = resolvePaymentBillingMonth(target, txDate, currentMonthPrefix);
                const cycleKey = `${target.itemType}:${target.id}:${billingMonth}`;

                if (target.itemType === 'bill') {
                    const previousAmount = Number(target.amount) || 0;
                    const shouldFlipBillPaid = billingMonth === getBillTargetMonth(target, currentMonthPrefix);

                    let billUpdateOk = true;
                    if (shouldFlipBillPaid) {
                        const { error: updateErr } = await supabase
                            .from('bills')
                            .update({ paid: true, amount: newAmount })
                            .eq('id', target.id);
                        billUpdateOk = !updateErr;
                    }

                    let recordOk = false;
                    if (recordsAvailable) {
                        const newRecord = {
                            item_type: 'bill',
                            item_id: target.id,
                            billing_month: billingMonth,
                            for_due_date: forDueDate,
                            amount_paid: newAmount,
                            paid_date: txDate,
                            pending: Boolean(tx.pending),
                            source: 'bank_tx',
                            plaid_transaction_id: tx.transaction_id,
                            plaid_pending_transaction_id: tx.pending_transaction_id || null,
                        };
                        recordOk = await upsertPaymentRecordSafe(supabase, newRecord);
                        if (recordOk) {
                            paymentRecords.push(newRecord);
                        }
                    }

                    if (billUpdateOk || recordOk) {
                        newlyPaidIds.add(target.id);
                        newlyPaidCycleKeys.add(cycleKey);
                        matchedTxIdsThisRun.add(tx.transaction_id);
                        consumedTxIds.push(tx.transaction_id);
                        if (tx.pending_transaction_id) consumedTxIds.push(tx.pending_transaction_id);

                        matched.push({
                            item_type: 'bill',
                            bill_id: target.id,
                            bill_name: target.name,
                            bill_category: target.category,
                            previous_amount: previousAmount,
                            new_amount: newAmount,
                            transaction_id: tx.transaction_id,
                            transaction_name: tx.name,
                            merchant_name: tx.merchant_name || null,
                            transaction_date: tx.date,
                            pending: Boolean(tx.pending),
                            billing_month: billingMonth,
                        });
                    }
                } else {
                    const previousAmount = Number(target.payment_due) || Number(target.current_balance) || 0;
                    const targetDueMonth = target.due_date ? target.due_date.slice(0, 7) : null;
                    const shouldFlipCardPaid = !targetDueMonth || targetDueMonth === billingMonth;

                    let cardUpdateOk = true;
                    if (shouldFlipCardPaid) {
                        const { error: updateErr } = await supabase
                            .from('credit_cards')
                            .update({ paid: true })
                            .eq('id', target.id);
                        cardUpdateOk = !updateErr;
                    }

                    let recordOk = false;
                    if (recordsAvailable) {
                        const newRecord = {
                            item_type: 'card',
                            item_id: target.id,
                            billing_month: billingMonth,
                            for_due_date: forDueDate,
                            amount_paid: newAmount,
                            paid_date: txDate,
                            pending: Boolean(tx.pending),
                            source: 'bank_tx',
                            plaid_transaction_id: tx.transaction_id,
                            plaid_pending_transaction_id: tx.pending_transaction_id || null,
                        };
                        recordOk = await upsertPaymentRecordSafe(supabase, newRecord);
                        if (recordOk) {
                            paymentRecords.push(newRecord);
                        }
                    }

                    if (cardUpdateOk || recordOk) {
                        newlyPaidIds.add(target.id);
                        newlyPaidCycleKeys.add(cycleKey);
                        matchedTxIdsThisRun.add(tx.transaction_id);
                        consumedTxIds.push(tx.transaction_id);
                        if (tx.pending_transaction_id) consumedTxIds.push(tx.pending_transaction_id);

                        matched.push({
                            item_type: 'card',
                            bill_id: target.id,
                            bill_name: `${target.issuer} - ${target.name}`,
                            bill_category: 'Credit Card',
                            previous_amount: previousAmount,
                            new_amount: newAmount,
                            transaction_id: tx.transaction_id,
                            transaction_name: tx.name,
                            merchant_name: tx.merchant_name || null,
                            transaction_date: tx.date,
                            pending: Boolean(tx.pending),
                            billing_month: billingMonth,
                        });
                    }
                }
            }
        }

        if (defaultUserId) {
            await supabase.from('dashboard_metadata').upsert(
                {
                    user_id: defaultUserId,
                    key: 'plaid_sync_config',
                    value: JSON.stringify({
                        ...syncConfig,
                        lastSyncAt: syncedAtIso,
                        lastAutoRunDate: todayStr,
                    }),
                    updated_at: syncedAtIso,
                },
                { onConflict: 'user_id,key' }
            );

            await supabase.from('dashboard_metadata').upsert(
                {
                    user_id: defaultUserId,
                    key: 'checking_matched_tx_ids',
                    value: JSON.stringify(Array.from(new Set(consumedTxIds)).slice(-500)),
                    updated_at: syncedAtIso,
                },
                { onConflict: 'user_id,key' }
            );

            if (matched.length > 0) {
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: defaultUserId,
                        key: 'last_updated',
                        value: `Plaid checking sync (${matched.length} item${matched.length === 1 ? '' : 's'} paid)`,
                        updated_at: syncedAtIso,
                    },
                    { onConflict: 'user_id,key' }
                );
            }
        }

        const unmatchedTransactions = candidateTxs
            .filter(tx => {
                return (
                    !matchedTxIdsThisRun.has(tx.transaction_id) &&
                    !consumedTxIds.includes(tx.transaction_id) &&
                    !(tx.pending_transaction_id && consumedTxIds.includes(tx.pending_transaction_id))
                );
            })
            .map(tx => ({
                transaction_id: tx.transaction_id,
                name: tx.name,
                merchant_name: tx.merchant_name || null,
                original_description: tx.original_description || null,
                amount: Math.abs(Number(tx.amount)),
                date: tx.date,
                pending: Boolean(tx.pending),
            }));

        const allRecentTransactions = [...rawTransactions]
            .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
            .slice(0, 150)
            .map(tx => ({
                transaction_id: tx.transaction_id,
                pending_transaction_id: tx.pending_transaction_id || null,
                name: tx.name,
                merchant_name: tx.merchant_name || null,
                original_description: tx.original_description || null,
                amount: Number(tx.amount),
                date: tx.date,
                authorized_date: tx.authorized_date || null,
                pending: Boolean(tx.pending),
            }));

        if (defaultUserId) {
            await supabase.from('dashboard_metadata').upsert(
                {
                    user_id: defaultUserId,
                    key: 'checking_last_sync_snapshot',
                    value: JSON.stringify({
                        syncedAt: syncedAtIso,
                        dateRange: { startDate: startDateStr, endDate: todayStr, currentMonth: currentMonthPrefix },
                        matched,
                        existingMatches,
                        unmatchedTransactions,
                        allRecentTransactions,
                    }),
                    updated_at: syncedAtIso,
                },
                { onConflict: 'user_id,key' }
            );
        }

        return res.status(200).json({
            status: 'ok',
            syncedAt: syncedAtIso,
            dateRange: { startDate: startDateStr, endDate: todayStr, currentMonth: currentMonthPrefix },
            matched,
            existingMatches,
            unmatchedTransactions,
            allRecentTransactions,
            unpaidCheckingBills: checkingBills
                .filter(b =>
                    !newlyPaidIds.has(b.id) &&
                    !isBillSatisfied(b, getBillTargetMonth(b, currentMonthPrefix), paymentRecords, recordsAvailable)
                )
                .map(b => ({ ...b, plaid_match: savedMappings[b.id] || b.plaid_match || '' })),
            unpaidCreditCards: (mutableCreditCards || [])
                .filter(c => {
                    if (newlyPaidIds.has(c.id)) return false;
                    if (!recordsAvailable) return !c.paid;
                    const hasCurrent = Boolean(findPaymentRecord(paymentRecords, 'card', c.id, currentMonthPrefix));
                    const activeDueMonth = c.due_date ? c.due_date.slice(0, 7) : null;
                    const activePaid = Boolean(
                        c.paid || (activeDueMonth && findPaymentRecord(paymentRecords, 'card', c.id, activeDueMonth))
                    );
                    return !hasCurrent || !activePaid;
                })
                .map(c => ({ ...c, plaid_match: savedMappings[c.id] || c.plaid_match || '' })),
            mappings: savedMappings,
        });
    } catch (error) {
        console.error('Plaid Checking Bill Sync Error:', error.response?.data || error.message);
        return res.status(500).json({
            error: error.response?.data || error.message || 'Unknown error syncing checking bills',
        });
    }
}
