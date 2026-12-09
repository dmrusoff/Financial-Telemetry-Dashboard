import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { usePlaidLink } from 'react-plaid-link';
import { adminSupabase as supabase } from '../lib/supabase';
import { Link2, RefreshCw, Loader2, X, CheckCircle2, Link as LinkIcon, RotateCcw, Trash2, ShieldAlert, Archive } from 'lucide-react';
import {
    PaymentRecord,
    isCheckingBillSource,
    toETDateString,
    getCurrentMonthPrefix,
    getMonthOffsetPrefix,
    daysBetweenISO as daysBetween,
    isMissingRelationOrColumnError,
    fetchPaymentRecordsSafe,
    upsertPaymentRecordSafe,
    upgradePendingPaymentRecordSafe,
    resolvePaymentBillingMonth,
    findPaymentRecord,
    isCyclePaidForChecklist,
} from '../lib/paymentCycles';

interface PlaidLinkProps {
    onSuccess: () => void;
    table: 'banking' | 'credit_cards' | 'investments';
    targetLocalId?: string;
    targetLocalName?: string;
    variant?: 'button' | 'icon' | 'card';
}

export interface PlaidSyncConfig {
    autoSyncBills: boolean;
    autoSyncBalances: boolean;
    syncTime: string; // "HH:mm" in 24h Eastern Time
    bankingBalanceMode: 'available' | 'current';
    lastSyncAt: string | null;
    lastAutoRunDate?: string | null;
}

export type CreditCardPaymentMode = 'statement' | 'minimum' | 'manual';

export const DEFAULT_PLAID_SYNC_CONFIG: PlaidSyncConfig = {
    autoSyncBills: true,
    autoSyncBalances: true,
    syncTime: '07:00',
    bankingBalanceMode: 'available',
    lastSyncAt: null,
    lastAutoRunDate: null,
};

function getBankingBalance(plaidAcc: any, mode: 'available' | 'current' = 'available'): number {
    if (mode === 'current') {
        return plaidAcc?.balances?.current ?? plaidAcc?.balances?.available ?? 0;
    }
    return plaidAcc?.balances?.available ?? plaidAcc?.balances?.current ?? 0;
}

export async function loadPlaidSyncConfig(client: any = supabase): Promise<{
    config: PlaidSyncConfig;
    userId: string | null;
    paymentModes: Record<string, CreditCardPaymentMode>;
}> {
    const [{ data: metaRows }, { data: authData }] = await Promise.all([
        client.from('dashboard_metadata').select('*'),
        client.auth.getUser(),
    ]);
    const rows = metaRows || [];
    const userId = authData?.user?.id || rows.find((r: any) => r.user_id)?.user_id || null;
    const configRow = rows.find((r: any) => r.key === 'plaid_sync_config');
    const paymentModesRow = rows.find((r: any) => r.key === 'credit_card_payment_modes');
    let parsed: Partial<PlaidSyncConfig> = {};
    if (configRow?.value) {
        try {
            parsed = JSON.parse(configRow.value);
        } catch {
            parsed = {};
        }
    }
    let paymentModes: Record<string, CreditCardPaymentMode> = {};
    if (paymentModesRow?.value) {
        try {
            paymentModes = JSON.parse(paymentModesRow.value) || {};
        } catch {
            paymentModes = {};
        }
    }
    return {
        userId,
        paymentModes,
        config: {
            ...DEFAULT_PLAID_SYNC_CONFIG,
            ...parsed,
        },
    };
}

export async function savePlaidSyncConfig(
    nextConfig: PlaidSyncConfig,
    explicitUserId?: string | null,
    client: any = supabase
): Promise<PlaidSyncConfig> {
    let userId = explicitUserId;
    if (!userId) {
        const loaded = await loadPlaidSyncConfig(client);
        userId = loaded.userId;
    }
    if (userId) {
        await client.from('dashboard_metadata').upsert(
            {
                user_id: userId,
                key: 'plaid_sync_config',
                value: JSON.stringify(nextConfig),
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'user_id,key' }
        );
    }
    return nextConfig;
}

export const PLAID_FAILBACK_META_KEY = 'plaid_account1_failback';

export interface PlaidFailbackRow {
    table: 'banking' | 'credit_cards' | 'investments';
    id: string;
    label: string;
    plaid_account_id: string | null;
}

export interface PlaidFailbackItem {
    access_token: string;
    item_id: string | null;
    institution_name: string;
    backed_up_at: string;
    rows: PlaidFailbackRow[];
}

function formatFailbackRowLabel(table: 'banking' | 'credit_cards' | 'investments', row: any): string {
    if (table === 'banking') return `${row?.bank || 'Bank'} — ${row?.name || 'Account'}`;
    if (table === 'investments') return `${row?.brokerage || 'Brokerage'} — ${row?.type || 'Investment'}`;
    return `${row?.issuer || 'Card'} — ${row?.name || 'Card'}`;
}

export async function loadPlaidFailbackItems(client: any = supabase): Promise<{
    items: PlaidFailbackItem[];
    userId: string | null;
}> {
    const [{ data: metaRows }, { data: authData }] = await Promise.all([
        client.from('dashboard_metadata').select('*'),
        client.auth.getUser(),
    ]);
    const rows = metaRows || [];
    const userId = authData?.user?.id || rows.find((r: any) => r.user_id)?.user_id || null;
    const failbackRow = rows.find((r: any) => r.key === PLAID_FAILBACK_META_KEY);
    let items: PlaidFailbackItem[] = [];
    if (failbackRow?.value) {
        try {
            const parsed = JSON.parse(failbackRow.value);
            if (Array.isArray(parsed)) {
                items = parsed;
            }
        } catch {
            items = [];
        }
    }
    return { items, userId };
}

export async function savePlaidFailbackItems(
    items: PlaidFailbackItem[],
    explicitUserId?: string | null,
    client: any = supabase
): Promise<PlaidFailbackItem[]> {
    let userId = explicitUserId;
    if (!userId) {
        const loaded = await loadPlaidFailbackItems(client);
        userId = loaded.userId;
    }
    if (userId) {
        const { error } = await client.from('dashboard_metadata').upsert(
            {
                user_id: userId,
                key: PLAID_FAILBACK_META_KEY,
                value: JSON.stringify(items),
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'user_id,key' }
        );
        if (error) throw error;
    }
    return items;
}

export async function backupExistingRowTokensBeforeOverwrite(
    rowTargets: Array<{ table: 'banking' | 'credit_cards' | 'investments'; id: string; newAccessToken: string }>,
    client: any = supabase
): Promise<void> {
    if (!rowTargets.length) return;

    const selectCols: Record<'banking' | 'credit_cards' | 'investments', string> = {
        banking: 'id, name, bank, plaid_access_token, plaid_item_id, plaid_account_id',
        credit_cards: 'id, name, issuer, plaid_access_token, plaid_item_id, plaid_account_id',
        investments: 'id, type, brokerage, plaid_access_token, plaid_item_id, plaid_account_id',
    };

    const fetchedRows = await Promise.all(
        rowTargets.map(async (target) => {
            const { data } = await client
                .from(target.table)
                .select(selectCols[target.table])
                .eq('id', target.id)
                .single();
            return { target, row: data };
        })
    );

    const rowsToBackup = fetchedRows.filter(
        ({ target, row }) => row?.plaid_access_token && row.plaid_access_token !== target.newAccessToken
    );
    if (rowsToBackup.length === 0) return;

    const { items: existingItems, userId } = await loadPlaidFailbackItems(client);
    const byToken = new Map<string, PlaidFailbackItem>();
    for (const item of existingItems) {
        if (item?.access_token) {
            byToken.set(item.access_token, {
                ...item,
                rows: [...(item.rows || [])],
            });
        }
    }

    const nowIso = new Date().toISOString();
    let changed = false;

    for (const { row, target } of rowsToBackup) {
        const oldToken: string = row.plaid_access_token;
        const institutionName =
            row.bank || row.issuer || row.brokerage || 'Plaid Connection';
        const fbRow: PlaidFailbackRow = {
            table: target.table,
            id: row.id,
            label: formatFailbackRowLabel(target.table, row),
            plaid_account_id: row.plaid_account_id || null,
        };

        const existing = byToken.get(oldToken);
        if (!existing) {
            byToken.set(oldToken, {
                access_token: oldToken,
                item_id: row.plaid_item_id || null,
                institution_name: institutionName,
                backed_up_at: nowIso,
                rows: [fbRow],
            });
            changed = true;
        } else {
            const rowKey = `${fbRow.table}:${fbRow.id}`;
            const idx = existing.rows.findIndex((r) => `${r.table}:${r.id}` === rowKey);
            if (idx === -1) {
                existing.rows.push(fbRow);
                changed = true;
            } else if (
                existing.rows[idx].plaid_account_id !== fbRow.plaid_account_id ||
                existing.rows[idx].label !== fbRow.label
            ) {
                existing.rows[idx] = fbRow;
                changed = true;
            }
            if (!existing.item_id && row.plaid_item_id) {
                existing.item_id = row.plaid_item_id;
                changed = true;
            }
        }
    }

    if (changed) {
        await savePlaidFailbackItems(Array.from(byToken.values()), userId, client);
    }
}

export async function syncPlaidBalancesCore(overrideMode?: 'available' | 'current', client: any = supabase): Promise<string> {
    const { config, userId, paymentModes } = await loadPlaidSyncConfig(client);
    const balanceMode = overrideMode || config.bankingBalanceMode || 'available';
    const currentMonthPrefix = getCurrentMonthPrefix();
    const prevMonthPrefix = getMonthOffsetPrefix(currentMonthPrefix, -1);

    const [{ data: banking }, { data: cards }, { data: investments }, paymentRecordsRes] = await Promise.all([
        client.from('banking').select('*').not('plaid_access_token', 'is', null),
        client.from('credit_cards').select('*').not('plaid_access_token', 'is', null),
        client.from('investments').select('*').not('plaid_access_token', 'is', null),
        fetchPaymentRecordsSafe(client, prevMonthPrefix),
    ]);

    const paymentRecords = paymentRecordsRes.records;
    const recordsAvailable = paymentRecordsRes.available;

    const allToSync = [
        ...(banking || []).map((a: any) => ({ ...a, table: 'banking' })),
        ...(cards || []).map((c: any) => ({ ...c, table: 'credit_cards' })),
        ...(investments || []).map((i: any) => ({ ...i, table: 'investments' })),
    ];

    const uniqueTokens = Array.from(new Set(allToSync.map(a => a.plaid_access_token).filter(Boolean)));
    const syncedAt = new Date().toISOString();

    for (const token of uniqueTokens) {
        const response = await fetch('/api/plaid/get-balances', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ access_token: token }),
        });
        const data = await response.json();
        if (data.liabilitiesError) {
            console.warn('Plaid Liabilities error:', data.liabilitiesError);
        }

        const creditLiabilities: any[] = data.liabilities?.credit || [];

        for (const plaidAcc of data.accounts || []) {
            const localAcc = allToSync.find(a => a.plaid_account_id === plaidAcc.account_id);
            if (localAcc) {
                const updateData: any = {
                    last_plaid_sync: syncedAt,
                };

                if (localAcc.table === 'banking') {
                    updateData.balance = getBankingBalance(plaidAcc, balanceMode);
                } else if (localAcc.table === 'investments') {
                    updateData.balance = plaidAcc.balances.current;
                } else {
                    const currentBal = Number(plaidAcc.balances?.current ?? 0);
                    updateData.current_balance = currentBal;
                    const creditLiability = creditLiabilities.find(
                        (l: any) => l.account_id === plaidAcc.account_id
                    );
                    if (creditLiability) {
                        const paymentMode: CreditCardPaymentMode = paymentModes[localAcc.id] || 'statement';
                        const statementDate: string | null = creditLiability.last_statement_issue_date || null;
                        const nextDueDate: string | null = creditLiability.next_payment_due_date || null;
                        const lastPaymentAmount = Number(creditLiability.last_payment_amount ?? 0);
                        const lastPaymentDate: string | null = creditLiability.last_payment_date || null;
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

                        // Automatically reset paid = false when a new unpaid statement rolls out,
                        // while preserving paid = true if a checking payment record already exists for that due cycle.
                        const effectiveDueDate = nextDueDate || localAcc.due_date || null;
                        const activeCycleMonth = effectiveDueDate ? effectiveDueDate.slice(0, 7) : null;
                        const existingCycleRecord = activeCycleMonth
                            ? findPaymentRecord(paymentRecords, 'card', localAcc.id, activeCycleMonth)
                            : undefined;

                        updateData.paid = Boolean(isStatementSatisfied || existingCycleRecord);

                        // Also record payment history from Plaid Liabilities when a payment occurred
                        if (recordsAvailable && lastPaymentDate && lastPaymentAmount > 0) {
                            const paidBelongsToActiveCycle = Boolean(
                                statementDate && lastPaymentDate >= statementDate && nextDueDate
                            );
                            const paidMonth = paidBelongsToActiveCycle && nextDueDate
                                ? nextDueDate.slice(0, 7)
                                : lastPaymentDate.slice(0, 7);
                            const forDueDate = paidBelongsToActiveCycle ? nextDueDate : null;

                            await upsertPaymentRecordSafe(client, {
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

                const { error: updErr } = await client
                    .from(localAcc.table)
                    .update(updateData)
                    .eq('id', localAcc.id);

                if (updErr && updateData.last_statement_issue_date !== undefined && isMissingRelationOrColumnError(updErr)) {
                    const { last_statement_issue_date: _ignored, ...fallbackData } = updateData;
                    await client
                        .from(localAcc.table)
                        .update(fallbackData)
                        .eq('id', localAcc.id);
                }
            }
        }
    }

    const updatedConfig: PlaidSyncConfig = {
        ...config,
        bankingBalanceMode: balanceMode,
        lastSyncAt: syncedAt,
    };
    await savePlaidSyncConfig(updatedConfig, userId, client);

    return syncedAt;
}

// Helper: determine which dashboard table a Plaid account likely belongs to
function detectTable(plaidAcc: any): 'banking' | 'credit_cards' | 'investments' {
    const type = plaidAcc.type?.toLowerCase() || '';
    const subtype = plaidAcc.subtype?.toLowerCase() || '';
    if (type === 'credit' || subtype === 'credit card') return 'credit_cards';
    if (type === 'investment' || type === 'brokerage' || subtype === 'brokerage' || subtype === '401k' || subtype === 'ira' || subtype === 'roth') return 'investments';
    return 'banking';
}

const TABLE_LABELS: Record<string, string> = {
    banking: '🏦 Banking',
    credit_cards: '💳 Credit Cards',
    investments: '📈 Investments',
};

export const PlaidLink: React.FC<PlaidLinkProps> = ({ onSuccess, table, targetLocalId, targetLocalName, variant = 'button' }) => {
    const [linkToken, setLinkToken] = useState<string | null>(null);
    const [isLoading, setIsLoading] = useState(false);

    // Mapping Modal State
    const [pendingAccounts, setPendingAccounts] = useState<any[]>([]);
    const [allLocalAccounts, setAllLocalAccounts] = useState<Record<string, any[]>>({
        banking: [],
        credit_cards: [],
        investments: [],
    });
    const [tableOverrides, setTableOverrides] = useState<Record<string, string>>({});
    const [mappings, setMappings] = useState<Record<string, string>>({});
    const [plaidInfo, setPlaidInfo] = useState<any>(null);

    const generateToken = async () => {
        setIsLoading(true);
        try {
            const response = await fetch('/api/plaid/create-link-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ table }),
            });
            const data = await response.json();
            setLinkToken(data.link_token);
        } catch (error) {
            console.error('Error generating link token:', error);
        } finally {
            setIsLoading(false);
        }
    };

    const fetchAllLocalAccounts = async () => {
        const [banking, cards, investments] = await Promise.all([
            supabase.from('banking').select('id, name, bank' as any).order('name'),
            supabase.from('credit_cards').select('id, name, issuer' as any).order('name'),
            supabase.from('investments').select('id, type, brokerage' as any).order('type'),
        ]);
        setAllLocalAccounts({
            banking: banking.data || [],
            credit_cards: cards.data || [],
            investments: investments.data || [],
        });
    };

    const handleOnSuccess = useCallback(async (public_token: string, metadata: any) => {
        setIsLoading(true);
        try {
            const exchangeResponse = await fetch('/api/plaid/exchange-public-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ public_token }),
            });
            const { access_token, item_id } = await exchangeResponse.json();

            const balanceResponse = await fetch('/api/plaid/get-balances', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ access_token }),
            });
            const balanceData = await balanceResponse.json();

            setPlaidInfo({ access_token, item_id, institution: metadata.institution });

            if (targetLocalId && balanceData.accounts.length === 1) {
                const plaidAcc = balanceData.accounts[0];
                const updateData: any = {
                    plaid_access_token: access_token,
                    plaid_item_id: item_id,
                    plaid_account_id: plaidAcc.account_id,
                    last_plaid_sync: new Date().toISOString()
                };

                if (table === 'banking') {
                    updateData.balance = getBankingBalance(plaidAcc, 'available');
                } else if (table === 'investments') {
                    updateData.balance = plaidAcc.balances.current;
                } else {
                    updateData.current_balance = plaidAcc.balances.current;
                }

                await backupExistingRowTokensBeforeOverwrite([
                    { table, id: targetLocalId, newAccessToken: access_token },
                ]);

                await supabase.from(table).update(updateData).eq('id', targetLocalId);

                setIsLoading(false);
                onSuccess();
                return;
            }

            const overrides: Record<string, string> = {};
            const enrichedAccounts = balanceData.accounts.map((acc: any) => {
                overrides[acc.account_id] = detectTable(acc);
                return {
                    ...acc,
                    plaidInfo: { access_token, item_id, institution: metadata.institution }
                };
            });
            setTableOverrides(overrides);

            setPendingAccounts(enrichedAccounts);
            await fetchAllLocalAccounts();
            setIsLoading(false);
        } catch (error) {
            console.error('Error in Plaid success handler:', error);
            setIsLoading(false);
        }
    }, [table, targetLocalId, onSuccess]);

    const confirmMapping = async () => {
        setIsLoading(true);
        try {
            const existingTargets = pendingAccounts
                .map((plaidAcc) => {
                    const localId = mappings[plaidAcc.account_id];
                    const targetTable = (tableOverrides[plaidAcc.account_id] || table) as 'banking' | 'credit_cards' | 'investments';
                    if (!localId || localId === 'NEW' || localId === 'SKIP') return null;
                    return {
                        table: targetTable,
                        id: localId,
                        newAccessToken: plaidAcc.plaidInfo.access_token,
                    };
                })
                .filter(Boolean) as Array<{ table: 'banking' | 'credit_cards' | 'investments'; id: string; newAccessToken: string }>;
            await backupExistingRowTokensBeforeOverwrite(existingTargets);

            for (const plaidAcc of pendingAccounts) {
                const localId = mappings[plaidAcc.account_id];
                const targetTable = (tableOverrides[plaidAcc.account_id] || table) as 'banking' | 'credit_cards' | 'investments';

                const updateData: any = {
                    name: plaidAcc.name,
                    plaid_access_token: plaidAcc.plaidInfo.access_token,
                    plaid_item_id: plaidAcc.plaidInfo.item_id,
                    plaid_account_id: plaidAcc.account_id,
                    last_plaid_sync: new Date().toISOString()
                };

                if (targetTable === 'banking') {
                    updateData.bank = plaidAcc.plaidInfo.institution.name;
                    updateData.balance = getBankingBalance(plaidAcc, 'available');
                } else if (targetTable === 'investments') {
                    delete updateData.name;
                    updateData.brokerage = plaidAcc.plaidInfo.institution.name;
                    updateData.balance = plaidAcc.balances.current;
                } else {
                    updateData.issuer = plaidAcc.plaidInfo.institution.name;
                    updateData.current_balance = plaidAcc.balances.current;
                }

                if (localId === 'NEW') {
                    const { data: lastItem } = await supabase.from(targetTable).select('sort_order').order('sort_order', { ascending: false }).limit(1);
                    updateData.sort_order = (lastItem?.[0]?.sort_order || 0) + 1;
                    if (targetTable === 'investments') updateData.type = plaidAcc.name || plaidAcc.subtype || 'Investment';
                    await supabase.from(targetTable).insert(updateData);
                } else if (localId && localId !== 'SKIP') {
                    const existingUpdate: any = {
                        plaid_access_token: plaidAcc.plaidInfo.access_token,
                        plaid_item_id: plaidAcc.plaidInfo.item_id,
                        plaid_account_id: plaidAcc.account_id,
                        last_plaid_sync: new Date().toISOString(),
                    };
                    if (targetTable === 'banking') {
                        existingUpdate.balance = getBankingBalance(plaidAcc, 'available');
                    } else if (targetTable === 'investments') {
                        existingUpdate.balance = plaidAcc.balances.current;
                    } else {
                        existingUpdate.current_balance = plaidAcc.balances.current;
                    }
                    await supabase.from(targetTable).update(existingUpdate).eq('id', localId);
                }
            }
            setPendingAccounts([]);
            setTableOverrides({});
            setMappings({});
            onSuccess();
        } catch (error) {
            console.error('Mapping Error:', error);
            alert('Error saving accounts. See console for details.');
        } finally {
            setIsLoading(false);
        }
    };

    const { open, ready } = usePlaidLink({
        token: linkToken,
        onSuccess: handleOnSuccess,
    });

    useEffect(() => {
        if (linkToken && ready) {
            open();
            setLinkToken(null);
        }
    }, [linkToken, ready, open]);

    return (
        <>
            {variant === 'button' ? (
                <button
                    onClick={(e) => { e.stopPropagation(); generateToken(); }}
                    disabled={isLoading}
                    className="flex items-center bg-emerald-600/90 hover:bg-emerald-500 text-white px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-lg shadow-emerald-500/30 disabled:opacity-50"
                >
                    {isLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Link2 className="w-4 h-4 mr-2" />}
                    {targetLocalName ? `Link ${targetLocalName}` : 'Link with Plaid'}
                </button>
            ) : variant === 'card' ? (
                <button
                    onClick={(e) => { e.stopPropagation(); generateToken(); }}
                    disabled={isLoading}
                    className="w-full overflow-hidden bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-white/5 p-4 sm:p-5 rounded-3xl shadow-lg hover:shadow-xl hover:bg-white dark:hover:bg-slate-800 transition-all text-left flex flex-col justify-between h-full group disabled:opacity-50"
                >
                    <div className="flex items-center gap-2 mb-2 w-full justify-between">
                         <div className="flex items-center gap-1.5 min-w-0">
                             <div className="w-2 h-2 flex-shrink-0 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)] group-hover:animate-pulse" />
                             <span className="text-[10px] font-black uppercase tracking-[0.15em] text-emerald-600 dark:text-emerald-400 truncate">Add Account</span>
                         </div>
                         {isLoading ? <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin text-gray-400" /> : <LinkIcon className="w-4 h-4 flex-shrink-0 text-gray-400 group-hover:text-emerald-500 transition-colors" />}
                    </div>
                    <div className="flex flex-col mt-3 cursor-pointer">
                        <span className="text-2xl sm:text-3xl font-black leading-none text-gray-900 dark:text-white group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                            {isLoading ? '...' : 'Link'}
                        </span>
                        <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider mt-1">With Plaid</span>
                    </div>
                </button>
            ) : (
                <button
                    onClick={(e) => { e.stopPropagation(); generateToken(); }}
                    disabled={isLoading}
                    className={`p-2 rounded-lg transition-all ${isLoading ? 'bg-emerald-100 dark:bg-emerald-500/20' : 'hover:bg-emerald-100 dark:hover:bg-emerald-500/20 text-gray-400 hover:text-emerald-600'}`}
                    title="Connect to Plaid"
                >
                    {isLoading ? <Loader2 className="w-4 h-4 animate-spin text-emerald-600" /> : <LinkIcon className="w-4 h-4" />}
                </button>
            )}

            {/* Mapping Modal */}
            {pendingAccounts.length > 0 && createPortal(
                <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-md z-[60] flex items-center justify-center p-4 overscroll-contain text-gray-900 dark:text-white" onClick={e => e.stopPropagation()}>
                    <div className="bg-white dark:bg-slate-800 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-[2.5rem] shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh] overscroll-contain">
                        <div className="shrink-0 p-8 border-b border-gray-100 dark:border-white/5 flex justify-between items-center bg-emerald-50/30 dark:bg-emerald-500/5">
                            <div>
                                <h3 className="text-2xl font-black tracking-tight text-gray-900 dark:text-white">Mapping: {plaidInfo?.institution?.name}</h3>
                                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Connect discovered accounts to your dashboard</p>
                            </div>
                            <button onClick={() => { setPendingAccounts([]); setTableOverrides({}); setMappings({}); }} className="p-2 hover:bg-gray-100 dark:hover:bg-white/5 rounded-full transition-colors">
                                <X className="w-6 h-6 text-gray-400" />
                            </button>
                        </div>

                        <div className="flex-1 min-h-0 p-8 overflow-y-auto overscroll-contain space-y-6">
                            {pendingAccounts.map((pAcc) => {
                                const detectedTable = tableOverrides[pAcc.account_id] || table;
                                const accountsForTable = allLocalAccounts[detectedTable] || [];

                                return (
                                    <div key={pAcc.account_id} className="group relative bg-gray-50/50 dark:bg-white/5 border border-gray-200/50 dark:border-white/5 p-5 rounded-3xl transition-all hover:border-emerald-500/30 hover:bg-white dark:hover:bg-slate-700/50">
                                        <div className="flex flex-col gap-4">
                                            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                                                <div className="flex-1">
                                                    <div className="text-xs font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400 mb-1 flex items-center gap-2">
                                                        <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]" />
                                                        {pAcc.type} · {pAcc.subtype}
                                                    </div>
                                                    <div className="text-lg font-bold text-gray-900 dark:text-white leading-tight">{pAcc.name}</div>
                                                    <div className="text-sm font-mono text-gray-400 mt-1 flex flex-wrap items-center gap-2">
                                                        <span>•••• {pAcc.mask || 'XXXX'}</span>
                                                        <span className="w-1 h-1 rounded-full bg-gray-300 dark:bg-gray-600" />
                                                        <span className="text-emerald-600/80 dark:text-emerald-400/80 font-bold">
                                                            ${(detectedTable === 'banking' ? (pAcc.balances.available ?? pAcc.balances.current) : pAcc.balances.current)?.toLocaleString('en-US', { minimumFractionDigits: 2 }) || '0.00'}
                                                        </span>
                                                        {detectedTable === 'banking' && pAcc.balances.available != null && pAcc.balances.available !== pAcc.balances.current && (
                                                            <span className="text-[11px] text-gray-400">
                                                                (Available · Settled: ${pAcc.balances.current?.toLocaleString('en-US', { minimumFractionDigits: 2 })})
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>

                                            {/* Category + Mapping Row */}
                                            <div className="flex flex-col md:flex-row gap-3">
                                                <div className="md:w-48">
                                                    <label className="block text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1.5 ml-1">Category</label>
                                                    <select
                                                        value={detectedTable}
                                                        onChange={(e) => {
                                                            setTableOverrides({ ...tableOverrides, [pAcc.account_id]: e.target.value });
                                                            const newMappings = { ...mappings };
                                                            delete newMappings[pAcc.account_id];
                                                            setMappings(newMappings);
                                                        }}
                                                        className="w-full bg-white dark:bg-slate-900 border border-gray-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-sm font-medium focus:ring-2 focus:ring-emerald-500/20 outline-none transition-all appearance-none cursor-pointer"
                                                    >
                                                        <option value="banking">{TABLE_LABELS.banking}</option>
                                                        <option value="credit_cards">{TABLE_LABELS.credit_cards}</option>
                                                        <option value="investments">{TABLE_LABELS.investments}</option>
                                                    </select>
                                                </div>

                                                <div className="flex-1">
                                                    <label className="block text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1.5 ml-1">Map to Dashboard</label>
                                                    <select
                                                        value={mappings[pAcc.account_id] || ''}
                                                        onChange={(e) => setMappings({ ...mappings, [pAcc.account_id]: e.target.value })}
                                                        className="w-full bg-white dark:bg-slate-900 border border-gray-200 dark:border-white/10 rounded-xl px-4 py-2.5 text-sm font-medium focus:ring-2 focus:ring-emerald-500/20 outline-none transition-all appearance-none cursor-pointer"
                                                    >
                                                        <option value="">Select an option...</option>
                                                        <option value="NEW">+ Create as New Account</option>
                                                        <option value="SKIP">Skip / Ignore</option>
                                                        {accountsForTable.length > 0 && (
                                                            <optgroup label={`Existing ${TABLE_LABELS[detectedTable]} Accounts`}>
                                                                {accountsForTable.map((lAcc: any) => (
                                                                    <option key={lAcc.id} value={lAcc.id}>
                                                                        {lAcc.bank || lAcc.brokerage || lAcc.issuer} - {lAcc.name || lAcc.type}
                                                                    </option>
                                                                ))}
                                                            </optgroup>
                                                        )}
                                                    </select>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>

                        <div className="shrink-0 p-8 border-t border-gray-100 dark:border-white/5 bg-gray-50/30 dark:bg-black/10 flex justify-end gap-3">
                            <button
                                onClick={() => { setPendingAccounts([]); setTableOverrides({}); setMappings({}); }}
                                className="px-6 py-3 rounded-2xl text-sm font-bold text-gray-500 hover:bg-gray-100 dark:hover:bg-white/5 transition-all"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={confirmMapping}
                                disabled={isLoading || Object.keys(mappings).length === 0}
                                className="px-8 py-3 rounded-2xl text-sm font-black bg-emerald-600 text-white hover:bg-emerald-500 shadow-xl shadow-emerald-500/30 transition-all disabled:opacity-50 disabled:shadow-none flex items-center gap-2"
                            >
                                {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                                Confirm Mapping
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </>
    );
};

export const SyncPlaidBalances: React.FC<{ onSuccess: () => void, variant?: 'button' | 'card' }> = ({ onSuccess, variant = 'button' }) => {
    const [isSyncing, setIsSyncing] = useState(false);

    const syncAll = async () => {
        setIsSyncing(true);
        try {
            await syncPlaidBalancesCore();
            onSuccess();
        } catch (error) {
            console.error('Sync Error:', error);
        } finally {
            setIsSyncing(false);
        }
    };

    return variant === 'card' ? (
        <button
            onClick={syncAll}
            disabled={isSyncing}
            className="w-full overflow-hidden bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-white/5 p-4 sm:p-5 rounded-3xl shadow-lg hover:shadow-xl hover:bg-white dark:hover:bg-slate-800 transition-all text-left flex flex-col justify-between h-full group disabled:opacity-50"
        >
            <div className="flex items-center gap-2 mb-2 w-full justify-between">
                 <div className="flex items-center gap-1.5 min-w-0">
                     <div className="w-2 h-2 flex-shrink-0 rounded-full bg-sky-500 shadow-[0_0_8px_rgba(14,165,233,0.5)] group-hover:animate-pulse" />
                     <span className="text-[10px] font-black uppercase tracking-[0.15em] text-sky-600 dark:text-sky-400 truncate">Plaid Sync</span>
                 </div>
                 {isSyncing ? <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin text-gray-400" /> : <RefreshCw className="w-4 h-4 flex-shrink-0 text-gray-400 group-hover:text-sky-500 transition-colors" />}
            </div>
            <div className="flex flex-col mt-3 cursor-pointer">
                <span className="text-2xl sm:text-3xl font-black leading-none text-gray-900 dark:text-white group-hover:text-sky-600 dark:group-hover:text-sky-400 transition-colors">
                    {isSyncing ? '...' : 'Sync'}
                </span>
                <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider mt-1">Balances</span>
            </div>
        </button>
    ) : (
        <button
            onClick={syncAll}
            disabled={isSyncing}
            className="flex items-center bg-indigo-600/90 hover:bg-indigo-500 text-white px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-lg shadow-indigo-500/30 disabled:opacity-50"
            title="Sync all Plaid-linked accounts"
        >
            <RefreshCw className={`w-4 h-4 mr-2 ${isSyncing ? 'animate-spin' : ''}`} />
            {isSyncing ? 'Syncing...' : 'Sync Balances'}
        </button>
    );
};

interface LinkedPlaidRow {
    table: 'banking' | 'credit_cards' | 'investments';
    id: string;
    label: string;
    last_plaid_sync?: string | null;
    plaid_account_id?: string | null;
}

interface PlaidConnectionGroup {
    access_token: string;
    item_id: string | null;
    institutionName: string;
    linkedRows: LinkedPlaidRow[];
    accounts: any[];
    error: string | null;
    liabilitiesError: string | null;
    plaidAccount: 'account_1' | 'account_2' | null;
}

export const ManagePlaidConnections: React.FC<{ onSuccess: () => void }> = ({ onSuccess }) => {
    const [isLoading, setIsLoading] = useState(false);
    const [modalOpen, setModalOpen] = useState(false);
    const [activeTab, setActiveTab] = useState<'connections' | 'remap' | 'failback'>('connections');
    const [connectionGroups, setConnectionGroups] = useState<PlaidConnectionGroup[]>([]);
    const [disconnectingToken, setDisconnectingToken] = useState<string | null>(null);
    const [updatingToken, setUpdatingToken] = useState<string | null>(null);
    const [updateLinkToken, setUpdateLinkToken] = useState<string | null>(null);
    const [pendingAccounts, setPendingAccounts] = useState<any[]>([]);
    const [allLocalAccounts, setAllLocalAccounts] = useState<Record<string, any[]>>({ banking: [], credit_cards: [], investments: [] });
    const [tableOverrides, setTableOverrides] = useState<Record<string, string>>({});
    const [mappings, setMappings] = useState<Record<string, string>>({});
    const [failbackItems, setFailbackItems] = useState<PlaidFailbackItem[]>([]);
    const [failbackUserId, setFailbackUserId] = useState<string | null>(null);
    const [currentRowTokenMap, setCurrentRowTokenMap] = useState<Record<string, string | null>>({});
    const [revertingToken, setRevertingToken] = useState<string | null>(null);
    const [revokingToken, setRevokingToken] = useState<string | null>(null);
    const [isBulkFailbackBusy, setIsBulkFailbackBusy] = useState(false);

    useEffect(() => {
        if (!modalOpen) return;
        const prevBodyOverflow = document.body.style.overflow;
        const prevHtmlOverflow = document.documentElement.style.overflow;
        document.body.style.overflow = 'hidden';
        document.documentElement.style.overflow = 'hidden';
        return () => {
            document.body.style.overflow = prevBodyOverflow;
            document.documentElement.style.overflow = prevHtmlOverflow;
        };
    }, [modalOpen]);

    const closeModal = () => {
        setModalOpen(false);
        setPendingAccounts([]);
        setConnectionGroups([]);
        setTableOverrides({});
        setMappings({});
    };

    const fetchAllLocalAccounts = async () => {
        const [banking, cards, investments] = await Promise.all([
            supabase.from('banking').select('id, name, bank' as any).order('name'),
            supabase.from('credit_cards').select('id, name, issuer' as any).order('name'),
            supabase.from('investments').select('id, type, brokerage' as any).order('type'),
        ]);
        setAllLocalAccounts({
            banking: banking.data || [],
            credit_cards: cards.data || [],
            investments: investments.data || [],
        });
    };

    const confirmMapping = async () => {
        setIsLoading(true);
        try {
            const existingTargets = pendingAccounts
                .map((plaidAcc) => {
                    const localId = mappings[plaidAcc.account_id];
                    const targetTable = (tableOverrides[plaidAcc.account_id] || 'banking') as 'banking' | 'credit_cards' | 'investments';
                    if (!localId || localId === 'NEW' || localId === 'SKIP') return null;
                    return {
                        table: targetTable,
                        id: localId,
                        newAccessToken: plaidAcc.plaidInfo.access_token,
                    };
                })
                .filter(Boolean) as Array<{ table: 'banking' | 'credit_cards' | 'investments'; id: string; newAccessToken: string }>;
            await backupExistingRowTokensBeforeOverwrite(existingTargets);

            for (const plaidAcc of pendingAccounts) {
                const localId = mappings[plaidAcc.account_id];
                const targetTable = (tableOverrides[plaidAcc.account_id] || 'banking') as 'banking' | 'credit_cards' | 'investments';

                if (!localId || localId === '') continue;

                const updateData: any = {
                    name: plaidAcc.name,
                    plaid_access_token: plaidAcc.plaidInfo.access_token,
                    plaid_item_id: plaidAcc.plaidInfo.item_id,
                    plaid_account_id: plaidAcc.account_id,
                    last_plaid_sync: new Date().toISOString()
                };

                if (targetTable === 'banking') {
                    updateData.bank = plaidAcc.plaidInfo.institution.name;
                    updateData.balance = getBankingBalance(plaidAcc, 'available');
                } else if (targetTable === 'investments') {
                    delete updateData.name;
                    updateData.brokerage = plaidAcc.plaidInfo.institution.name;
                    updateData.balance = plaidAcc.balances.current;
                } else {
                    updateData.issuer = plaidAcc.plaidInfo.institution.name;
                    updateData.current_balance = plaidAcc.balances.current;
                }

                if (localId === 'NEW') {
                    const { data: lastItem } = await supabase.from(targetTable).select('sort_order').order('sort_order', { ascending: false }).limit(1);
                    updateData.sort_order = (lastItem?.[0]?.sort_order || 0) + 1;
                    if (targetTable === 'investments') updateData.type = plaidAcc.name || plaidAcc.subtype || 'Investment';
                    await supabase.from(targetTable).insert(updateData);
                } else if (localId !== 'SKIP') {
                    const existingUpdate: any = {
                        plaid_access_token: plaidAcc.plaidInfo.access_token,
                        plaid_item_id: plaidAcc.plaidInfo.item_id,
                        plaid_account_id: plaidAcc.account_id,
                        last_plaid_sync: new Date().toISOString(),
                    };
                    if (targetTable === 'banking') {
                        existingUpdate.balance = getBankingBalance(plaidAcc, 'available');
                    } else if (targetTable === 'investments') {
                        existingUpdate.balance = plaidAcc.balances.current;
                    } else {
                        existingUpdate.current_balance = plaidAcc.balances.current;
                    }
                    await supabase.from(targetTable).update(existingUpdate).eq('id', localId);
                }
            }
            closeModal();
            onSuccess();
        } catch (error) {
            console.error('Mapping Error:', error);
            alert('Error saving accounts. See console for details.');
        } finally {
            setIsLoading(false);
        }
    };

    const disconnectConnection = async (group: PlaidConnectionGroup) => {
        const confirmMessage =
            group.plaidAccount === 'account_1'
                ? `⚠️ "${group.institutionName}" is on Plaid Account 1.\n\nDisconnecting calls Plaid itemRemove and PERMANENTLY revokes its Account 1 token, so you will NOT be able to revert to it later.\n\nTo migrate with failback, keep Account 1 connected, use "Link with Plaid" (Add Account), and map onto your existing rows.\n\nDisconnect and revoke anyway?`
                : `Disconnect "${group.institutionName}" from Plaid? This removes the Item from Plaid and clears its link from your dashboard rows.`;

        if (!window.confirm(confirmMessage)) {
            return;
        }

        setDisconnectingToken(group.access_token);
        try {
            const removeRes = await fetch('/api/plaid/remove-item', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ access_token: group.access_token }),
            });
            const removeData = await removeRes.json();
            if (!removeRes.ok && !removeData?.removed) {
                throw new Error(
                    removeData?.error?.error_message ||
                    removeData?.error ||
                    'Failed to remove connection from Plaid'
                );
            }

            const clearPayload = {
                plaid_access_token: null,
                plaid_item_id: null,
                plaid_account_id: null,
                last_plaid_sync: null,
            };
            await Promise.all(
                (['banking', 'credit_cards', 'investments'] as const).map(table =>
                    supabase
                        .from(table)
                        .update(clearPayload)
                        .eq('plaid_access_token', group.access_token)
                )
            );

            setConnectionGroups(prev => prev.filter(g => g.access_token !== group.access_token));
            setPendingAccounts(prev =>
                prev.filter(acc => acc.plaidInfo?.access_token !== group.access_token)
            );
            onSuccess();
        } catch (error: any) {
            console.error('Error disconnecting Plaid item:', error);
            alert(`Failed to disconnect: ${error?.message || 'Unknown error'}`);
        } finally {
            setDisconnectingToken(null);
        }
    };

    const startUpdateMode = async (group: PlaidConnectionGroup) => {
        setUpdatingToken(group.access_token);
        try {
            const primaryTable = group.linkedRows[0]?.table || 'credit_cards';
            const res = await fetch('/api/plaid/create-link-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    table: primaryTable,
                    access_token: group.access_token,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.link_token) {
                throw new Error(
                    data?.error?.error_message ||
                    data?.error ||
                    'Failed to create update link token'
                );
            }
            setUpdateLinkToken(data.link_token);
        } catch (error: any) {
            console.error('Error starting Plaid update mode:', error);
            alert(`Failed to start update mode: ${error?.message || 'Unknown error'}`);
            setUpdatingToken(null);
        }
    };

    const { open: openUpdateLink, ready: updateLinkReady } = usePlaidLink({
        token: updateLinkToken,
        onSuccess: async () => {
            setUpdateLinkToken(null);
            setUpdatingToken(null);
            await openManager(true);
            onSuccess();
        },
        onExit: () => {
            setUpdateLinkToken(null);
            setUpdatingToken(null);
        },
    });

    useEffect(() => {
        if (updateLinkToken && updateLinkReady) {
            openUpdateLink();
        }
    }, [updateLinkToken, updateLinkReady, openUpdateLink]);

    const openManager = async (preserveTab = false) => {
        setIsLoading(true);
        try {
            const [{ data: banking }, { data: cards }, { data: investments }, failbackLoaded] = await Promise.all([
                supabase.from('banking').select('id, name, bank, plaid_access_token, plaid_item_id, plaid_account_id, last_plaid_sync').not('plaid_access_token', 'is', null),
                supabase.from('credit_cards').select('id, name, issuer, plaid_access_token, plaid_item_id, plaid_account_id, last_plaid_sync').not('plaid_access_token', 'is', null),
                supabase.from('investments').select('id, type, brokerage, plaid_access_token, plaid_item_id, plaid_account_id, last_plaid_sync').not('plaid_access_token', 'is', null),
                loadPlaidFailbackItems(),
            ]);

            const rowTokenMap: Record<string, string | null> = {};
            const groupMap = new Map<string, PlaidConnectionGroup>();
            const addRow = (
                token: string,
                itemId: string | null,
                institutionName: string,
                row: LinkedPlaidRow
            ) => {
                rowTokenMap[`${row.table}:${row.id}`] = token;
                if (!groupMap.has(token)) {
                    groupMap.set(token, {
                        access_token: token,
                        item_id: itemId || null,
                        institutionName: institutionName || 'Plaid Connection',
                        linkedRows: [],
                        accounts: [],
                        error: null,
                        liabilitiesError: null,
                        plaidAccount: null,
                    });
                }
                groupMap.get(token)!.linkedRows.push(row);
            };

            (banking || []).forEach((a: any) =>
                addRow(a.plaid_access_token, a.plaid_item_id, a.bank, {
                    table: 'banking',
                    id: a.id,
                    label: `${a.bank || 'Bank'} — ${a.name}`,
                    last_plaid_sync: a.last_plaid_sync,
                    plaid_account_id: a.plaid_account_id || null,
                })
            );
            (cards || []).forEach((c: any) =>
                addRow(c.plaid_access_token, c.plaid_item_id, c.issuer, {
                    table: 'credit_cards',
                    id: c.id,
                    label: `${c.issuer || 'Card'} — ${c.name}`,
                    last_plaid_sync: c.last_plaid_sync,
                    plaid_account_id: c.plaid_account_id || null,
                })
            );
            (investments || []).forEach((i: any) =>
                addRow(i.plaid_access_token, i.plaid_item_id, i.brokerage, {
                    table: 'investments',
                    id: i.id,
                    label: `${i.brokerage || 'Brokerage'} — ${i.type}`,
                    last_plaid_sync: i.last_plaid_sync,
                    plaid_account_id: i.plaid_account_id || null,
                })
            );

            const combinedAccounts: any[] = [];
            const overrides: Record<string, string> = {};
            const groups = Array.from(groupMap.values());

            for (const group of groups) {
                try {
                    const response = await fetch('/api/plaid/get-balances', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ access_token: group.access_token }),
                    });
                    const data = await response.json();
                    group.plaidAccount = data.plaidAccount || null;
                    if (data.liabilitiesError) {
                        group.liabilitiesError =
                            data.liabilitiesError?.error_code ||
                            data.liabilitiesError?.error_message ||
                            'LIABILITIES_ERROR';
                    }
                    if (data.accounts) {
                        group.accounts = data.accounts;
                        for (const acc of data.accounts) {
                            overrides[acc.account_id] = detectTable(acc);
                            combinedAccounts.push({
                                ...acc,
                                plaidInfo: {
                                    access_token: group.access_token,
                                    item_id: group.item_id,
                                    institution: { name: group.institutionName },
                                },
                            });
                        }
                    } else if (data.error) {
                        group.error =
                            data.error?.error_code ||
                            data.error?.error_message ||
                            (typeof data.error === 'string' ? data.error : 'Connection error');
                    }
                } catch (err: any) {
                    group.error = err?.message || 'Network error';
                }
            }

            setCurrentRowTokenMap(rowTokenMap);
            setFailbackItems(failbackLoaded.items);
            setFailbackUserId(failbackLoaded.userId);
            setConnectionGroups(groups);
            setTableOverrides(overrides);
            setPendingAccounts(combinedAccounts);
            if (!preserveTab) {
                setActiveTab('connections');
            }
            await fetchAllLocalAccounts();
            setModalOpen(true);
        } catch (error) {
            console.error('Error opening Plaid manager', error);
        } finally {
            setIsLoading(false);
        }
    };

    const snapshotAccount1Connections = async () => {
        const account1Groups = connectionGroups.filter(g => g.plaidAccount === 'account_1');
        if (account1Groups.length === 0) {
            alert('No active Account 1 connections found to snapshot.');
            return;
        }
        setIsBulkFailbackBusy(true);
        try {
            const byToken = new Map<string, PlaidFailbackItem>();
            for (const item of failbackItems) {
                byToken.set(item.access_token, { ...item, rows: [...(item.rows || [])] });
            }
            const nowIso = new Date().toISOString();
            for (const g of account1Groups) {
                const existing = byToken.get(g.access_token);
                const groupRows: PlaidFailbackRow[] = g.linkedRows.map(r => ({
                    table: r.table,
                    id: r.id,
                    label: r.label,
                    plaid_account_id: r.plaid_account_id || null,
                }));
                if (!existing) {
                    byToken.set(g.access_token, {
                        access_token: g.access_token,
                        item_id: g.item_id,
                        institution_name: g.institutionName,
                        backed_up_at: nowIso,
                        rows: groupRows,
                    });
                } else {
                    for (const row of groupRows) {
                        const rowKey = `${row.table}:${row.id}`;
                        const idx = existing.rows.findIndex(r => `${r.table}:${r.id}` === rowKey);
                        if (idx === -1) {
                            existing.rows.push(row);
                        } else {
                            existing.rows[idx] = row;
                        }
                    }
                }
            }
            const saved = await savePlaidFailbackItems(Array.from(byToken.values()), failbackUserId);
            setFailbackItems(saved);
        } catch (error: any) {
            console.error('Error snapshotting Account 1 connections:', error);
            alert(`Failed to snapshot Account 1 connections: ${error?.message || 'Unknown error'}`);
        } finally {
            setIsBulkFailbackBusy(false);
        }
    };

    const revertToAccount1 = async (item: PlaidFailbackItem) => {
        if (
            !window.confirm(
                `Revert ${item.rows.length} row(s) for "${item.institution_name}" back to Plaid Account 1 (${item.item_id || 'legacy item'})?\n\nNote: This restores the Account 1 token on those rows without revoking any Account 2 token.`
            )
        ) {
            return;
        }
        setRevertingToken(item.access_token);
        try {
            for (const row of item.rows) {
                const { error } = await supabase
                    .from(row.table)
                    .update({
                        plaid_access_token: item.access_token,
                        plaid_item_id: item.item_id,
                        plaid_account_id: row.plaid_account_id,
                    })
                    .eq('id', row.id);
                if (error) throw error;
            }
            await openManager(true);
            onSuccess();
        } catch (error: any) {
            console.error('Error reverting to Account 1:', error);
            alert(`Failed to revert: ${error?.message || 'Unknown error'}`);
        } finally {
            setRevertingToken(null);
        }
    };

    const revokeFailbackItem = async (item: PlaidFailbackItem) => {
        const activeRowCount = item.rows.filter(
            r => currentRowTokenMap[`${r.table}:${r.id}`] === item.access_token
        ).length;
        const confirmMsg =
            activeRowCount > 0
                ? `⚠️ ${activeRowCount} dashboard row(s) are STILL actively using this Account 1 token!\n\nRevoking will permanently remove "${item.institution_name}" from Plaid Account 1 and disconnect those rows.\n\nContinue?`
                : `Revoke "${item.institution_name}" from Plaid Account 1 and delete this failback backup?\n\nMigrated Account 2 rows will NOT be touched.`;

        if (!window.confirm(confirmMsg)) {
            return;
        }

        setRevokingToken(item.access_token);
        try {
            const removeRes = await fetch('/api/plaid/remove-item', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ access_token: item.access_token }),
            });
            const removeData = await removeRes.json();
            if (!removeRes.ok && !removeData?.removed) {
                throw new Error(
                    removeData?.error?.error_message ||
                    removeData?.error ||
                    'Failed to remove item from Plaid'
                );
            }

            await Promise.all(
                (['banking', 'credit_cards', 'investments'] as const).map(table =>
                    supabase
                        .from(table)
                        .update({
                            plaid_access_token: null,
                            plaid_item_id: null,
                            plaid_account_id: null,
                            last_plaid_sync: null,
                        })
                        .eq('plaid_access_token', item.access_token)
                )
            );

            const nextItems = failbackItems.filter(i => i.access_token !== item.access_token);
            await savePlaidFailbackItems(nextItems, failbackUserId);
            setFailbackItems(nextItems);
            await openManager(true);
            onSuccess();
        } catch (error: any) {
            console.error('Error revoking failback item:', error);
            alert(`Failed to revoke failback item: ${error?.message || 'Unknown error'}`);
        } finally {
            setRevokingToken(null);
        }
    };

    const revokeAllMigrated = async () => {
        const migratedItems = failbackItems.filter(item =>
            item.rows.every(r => currentRowTokenMap[`${r.table}:${r.id}`] !== item.access_token)
        );
        if (migratedItems.length === 0) return;

        if (
            !window.confirm(
                `Revoke ${migratedItems.length} migrated Account 1 item(s) from Plaid and clean up their failback backups?\n\nYour Account 2 connections will remain untouched.`
            )
        ) {
            return;
        }

        setIsBulkFailbackBusy(true);
        const failedInstitutions: string[] = [];
        let remainingItems = [...failbackItems];
        try {
            for (const item of migratedItems) {
                try {
                    const removeRes = await fetch('/api/plaid/remove-item', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ access_token: item.access_token }),
                    });
                    const removeData = await removeRes.json();
                    if (!removeRes.ok && !removeData?.removed) {
                        throw new Error(
                            removeData?.error?.error_message ||
                            removeData?.error ||
                            'Failed to remove item'
                        );
                    }
                    remainingItems = remainingItems.filter(i => i.access_token !== item.access_token);
                } catch (err) {
                    console.error(`Failed to revoke ${item.institution_name}:`, err);
                    failedInstitutions.push(item.institution_name);
                }
            }
            await savePlaidFailbackItems(remainingItems, failbackUserId);
            setFailbackItems(remainingItems);
            if (failedInstitutions.length > 0) {
                alert(`Some items could not be revoked: ${failedInstitutions.join(', ')}`);
            }
            await openManager(true);
            onSuccess();
        } catch (error: any) {
            console.error('Error during bulk revoke:', error);
            alert(`Failed to clean up migrated backups: ${error?.message || 'Unknown error'}`);
        } finally {
            setIsBulkFailbackBusy(false);
        }
    };

    const migratedFailbackCount = useMemo(
        () =>
            failbackItems.filter(item =>
                item.rows.every(r => currentRowTokenMap[`${r.table}:${r.id}`] !== item.access_token)
            ).length,
        [failbackItems, currentRowTokenMap]
    );

    return (
        <>
            <button
                onClick={() => openManager(false)}
                disabled={isLoading}
                className="w-full overflow-hidden bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-white/5 p-4 sm:p-5 rounded-3xl shadow-lg hover:shadow-xl hover:bg-white dark:hover:bg-slate-800 transition-all text-left flex flex-col justify-between h-full group disabled:opacity-50"
            >
                <div className="flex items-center gap-2 mb-2 w-full justify-between">
                     <div className="flex items-center gap-1.5 min-w-0">
                         <div className="w-2 h-2 flex-shrink-0 rounded-full bg-indigo-500 shadow-[0_0_8px_rgba(99,102,241,0.5)] group-hover:animate-pulse" />
                         <span className="text-[10px] font-black uppercase tracking-[0.15em] text-indigo-600 dark:text-indigo-400 truncate">Plaid Mapping</span>
                     </div>
                     {isLoading ? <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin text-gray-400" /> : <LinkIcon className="w-4 h-4 flex-shrink-0 text-gray-400 group-hover:text-indigo-500 transition-colors" />}
                </div>
                <div className="flex flex-col mt-3 cursor-pointer">
                    <span className="text-2xl sm:text-3xl font-black leading-none text-gray-900 dark:text-white group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                        {isLoading ? '...' : 'Manage'}
                    </span>
                    <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider mt-1">Connections</span>
                </div>
            </button>

            {modalOpen && createPortal(
                <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-md z-[60] flex items-center justify-center p-4 overscroll-contain text-gray-900 dark:text-white" onClick={closeModal}>
                    <div className="bg-white dark:bg-slate-800 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-[2.5rem] shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh] overscroll-contain" onClick={e => e.stopPropagation()}>
                        <div className="shrink-0 p-6 sm:p-8 border-b border-gray-100 dark:border-white/5 flex flex-col gap-4 bg-slate-50/30 dark:bg-white/5">
                            <div className="flex justify-between items-start gap-4">
                                <div>
                                    <h3 className="text-2xl font-black tracking-tight text-gray-900 dark:text-white">Active Plaid Connections</h3>
                                    <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">View all Plaid items, disconnect individually to free slots, or remap accounts</p>
                                </div>
                                <button onClick={closeModal} className="p-2 hover:bg-gray-100 dark:hover:bg-white/5 rounded-full transition-colors">
                                    <X className="w-6 h-6 text-gray-400" />
                                </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 bg-gray-100 dark:bg-slate-900/80 p-1 rounded-xl border border-gray-200/60 dark:border-white/10 w-fit">
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('connections')}
                                    className={`px-3.5 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all ${
                                        activeTab === 'connections'
                                            ? 'bg-indigo-600 text-white shadow-sm'
                                            : 'text-gray-500 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                >
                                    Connections ({connectionGroups.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('remap')}
                                    className={`px-3.5 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all ${
                                        activeTab === 'remap'
                                            ? 'bg-indigo-600 text-white shadow-sm'
                                            : 'text-gray-500 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                >
                                    Remap Accounts ({pendingAccounts.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('failback')}
                                    className={`px-3.5 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all ${
                                        activeTab === 'failback'
                                            ? 'bg-amber-600 text-white shadow-sm'
                                            : 'text-gray-500 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                >
                                    Failback ({failbackItems.length})
                                </button>
                            </div>
                        </div>

                        <div className="flex-1 min-h-0 p-6 sm:p-8 overflow-y-auto overscroll-contain space-y-4">
                            {activeTab === 'connections' ? (
                                connectionGroups.length > 0 ? (
                                    <>
                                        {connectionGroups.some(g => g.plaidAccount === 'account_1') && (
                                            <div className="bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200/80 dark:border-amber-500/20 rounded-2xl p-4 flex items-start gap-3 text-xs text-amber-900 dark:text-amber-200">
                                                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                                                <div>
                                                    <span className="font-bold">Migrating to Account 2 with failback:</span> Keep Account 1 items connected here, click <span className="font-bold">Link with Plaid</span> (Add Account), and map onto your existing dashboard rows. Your Account 1 tokens are backed up automatically in the <span className="font-bold">Failback</span> tab.
                                                </div>
                                            </div>
                                        )}
                                        {connectionGroups.map(group => {
                                            const isDisconnecting = disconnectingToken === group.access_token;
                                            const isUpdating = updatingToken === group.access_token;
                                            const needsReauth = Boolean(group.error || group.liabilitiesError);
                                            return (
                                                <div
                                                    key={group.access_token}
                                                    className="bg-gray-50/70 dark:bg-white/5 border border-gray-200/60 dark:border-white/10 p-5 rounded-3xl flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                                                >
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex flex-wrap items-center gap-2 mb-1.5">
                                                            <span className="text-base font-bold text-gray-900 dark:text-white">
                                                                {group.institutionName}
                                                            </span>
                                                            {group.plaidAccount === 'account_1' && (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                    Account 1 (Legacy)
                                                                </span>
                                                            )}
                                                            {group.plaidAccount === 'account_2' && (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 font-bold uppercase">
                                                                    Account 2
                                                                </span>
                                                            )}
                                                            {group.error ? (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-500/20 text-red-700 dark:text-red-300 font-bold uppercase">
                                                                    {group.error}
                                                                </span>
                                                            ) : (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold uppercase">
                                                                    Active · {group.accounts.length} acct{group.accounts.length === 1 ? '' : 's'}
                                                                </span>
                                                            )}
                                                            {group.liabilitiesError && (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                    Liabilities: {group.liabilitiesError}
                                                                </span>
                                                            )}
                                                        </div>
                                                        {group.item_id && (
                                                            <div className="text-[11px] font-mono text-gray-400 truncate mb-2">
                                                                Item ID: {group.item_id}
                                                            </div>
                                                        )}
                                                        <div className="flex flex-wrap gap-1.5">
                                                            {group.linkedRows.map(row => (
                                                                <span
                                                                    key={`${row.table}-${row.id}`}
                                                                    className="text-xs px-2.5 py-1 rounded-xl bg-white dark:bg-slate-900 border border-gray-200/70 dark:border-white/10 text-gray-700 dark:text-gray-300 font-medium"
                                                                >
                                                                    {row.table === 'banking' ? '🏦' : row.table === 'credit_cards' ? '💳' : '📈'} {row.label}
                                                                </span>
                                                            ))}
                                                        </div>
                                                    </div>
                                                    <div className="flex items-center gap-2 shrink-0">
                                                        <button
                                                            type="button"
                                                            onClick={() => startUpdateMode(group)}
                                                            disabled={isUpdating || Boolean(updatingToken) || Boolean(disconnectingToken)}
                                                            className={`px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider shadow-sm transition-all disabled:opacity-50 flex items-center justify-center gap-1.5 ${
                                                                needsReauth
                                                                    ? 'bg-amber-500 hover:bg-amber-400 text-white'
                                                                    : 'bg-indigo-600/90 hover:bg-indigo-500 text-white'
                                                            }`}
                                                            title="Update / re-authenticate this existing Plaid connection without using a new connection slot"
                                                        >
                                                            {isUpdating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                                            {isUpdating ? 'Opening...' : needsReauth ? 'Grant Consent' : 'Reauth'}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => disconnectConnection(group)}
                                                            disabled={isDisconnecting || Boolean(disconnectingToken) || Boolean(updatingToken)}
                                                            className="px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider bg-red-600/90 hover:bg-red-500 text-white shadow-sm transition-all disabled:opacity-50 flex items-center justify-center gap-1.5"
                                                        >
                                                            {isDisconnecting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                                            {isDisconnecting ? 'Removing...' : 'Disconnect'}
                                                        </button>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </>
                                ) : (
                                    <div className="text-sm text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/5 rounded-2xl p-6 text-center">
                                        No active Plaid connections found in your dashboard.
                                    </div>
                                )
                            ) : activeTab === 'failback' ? (
                                <div className="space-y-4">
                                    <div className="flex flex-wrap items-center justify-between gap-3 bg-gray-50/70 dark:bg-white/5 border border-gray-200/60 dark:border-white/10 p-4 rounded-2xl">
                                        <div className="text-xs text-gray-600 dark:text-gray-300">
                                            Backed-up Account 1 items stay usable until revoked. Revert if Account 2 fails, or revoke once migrated.
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                                            <button
                                                type="button"
                                                onClick={snapshotAccount1Connections}
                                                disabled={isBulkFailbackBusy || !connectionGroups.some(g => g.plaidAccount === 'account_1')}
                                                className="px-3 py-2 rounded-xl text-xs font-black uppercase tracking-wider bg-indigo-600/90 hover:bg-indigo-500 text-white shadow-sm transition-all disabled:opacity-40 flex items-center gap-1.5"
                                            >
                                                <Archive className="w-3.5 h-3.5" />
                                                Snapshot Account 1
                                            </button>
                                            <button
                                                type="button"
                                                onClick={revokeAllMigrated}
                                                disabled={isBulkFailbackBusy || migratedFailbackCount === 0}
                                                className="px-3 py-2 rounded-xl text-xs font-black uppercase tracking-wider bg-red-600/90 hover:bg-red-500 text-white shadow-sm transition-all disabled:opacity-40 flex items-center gap-1.5"
                                            >
                                                {isBulkFailbackBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                                                Revoke All Migrated ({migratedFailbackCount})
                                            </button>
                                        </div>
                                    </div>

                                    {failbackItems.length > 0 ? (
                                        failbackItems.map(item => {
                                            const activeRowCount = item.rows.filter(
                                                r => currentRowTokenMap[`${r.table}:${r.id}`] === item.access_token
                                            ).length;
                                            const isFullyActive = activeRowCount === item.rows.length;
                                            const isFullyMigrated = activeRowCount === 0;
                                            const isReverting = revertingToken === item.access_token;
                                            const isRevoking = revokingToken === item.access_token;
                                            const busyAny = Boolean(revertingToken) || Boolean(revokingToken) || isBulkFailbackBusy;

                                            return (
                                                <div
                                                    key={item.access_token}
                                                    className="bg-gray-50/70 dark:bg-white/5 border border-gray-200/60 dark:border-white/10 p-5 rounded-3xl flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                                                >
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex flex-wrap items-center gap-2 mb-1.5">
                                                            <span className="text-base font-bold text-gray-900 dark:text-white">
                                                                {item.institution_name}
                                                            </span>
                                                            {isFullyActive ? (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                    Active on Account 1
                                                                </span>
                                                            ) : isFullyMigrated ? (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold uppercase">
                                                                    Migrated · Standby
                                                                </span>
                                                            ) : (
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-100 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 font-bold uppercase">
                                                                    Partially Migrated ({item.rows.length - activeRowCount}/{item.rows.length})
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="text-[11px] font-mono text-gray-400 truncate mb-2">
                                                            {item.item_id ? `Item ID: ${item.item_id} · ` : ''}
                                                            Backed up {new Date(item.backed_up_at).toLocaleString()}
                                                        </div>
                                                        <div className="flex flex-wrap gap-1.5">
                                                            {item.rows.map(row => (
                                                                <span
                                                                    key={`${row.table}-${row.id}`}
                                                                    className="text-xs px-2.5 py-1 rounded-xl bg-white dark:bg-slate-900 border border-gray-200/70 dark:border-white/10 text-gray-700 dark:text-gray-300 font-medium"
                                                                >
                                                                    {row.table === 'banking' ? '🏦' : row.table === 'credit_cards' ? '💳' : '📈'} {row.label}
                                                                </span>
                                                            ))}
                                                        </div>
                                                    </div>
                                                    <div className="flex items-center gap-2 shrink-0">
                                                        <button
                                                            type="button"
                                                            onClick={() => revertToAccount1(item)}
                                                            disabled={busyAny || isFullyActive}
                                                            className="px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider bg-amber-500 hover:bg-amber-400 text-white shadow-sm transition-all disabled:opacity-40 flex items-center justify-center gap-1.5"
                                                            title="Restore Account 1 tokens onto these dashboard rows"
                                                        >
                                                            {isReverting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                                                            {isReverting ? 'Reverting...' : 'Revert to Account 1'}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => revokeFailbackItem(item)}
                                                            disabled={busyAny}
                                                            className="px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider bg-red-600/90 hover:bg-red-500 text-white shadow-sm transition-all disabled:opacity-40 flex items-center justify-center gap-1.5"
                                                            title="Remove from Plaid Account 1 and delete this failback entry"
                                                        >
                                                            {isRevoking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                                                            {isRevoking ? 'Revoking...' : 'Revoke & Clean Up'}
                                                        </button>
                                                    </div>
                                                </div>
                                            );
                                        })
                                    ) : (
                                        <div className="text-sm text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/5 rounded-2xl p-6 text-center">
                                            No Account 1 failback snapshots stored.
                                        </div>
                                    )}
                                </div>
                            ) : pendingAccounts.length > 0 ? (
                                pendingAccounts.map((pAcc) => {
                                    const detectedTable = tableOverrides[pAcc.account_id] || 'banking';
                                    const accountsForTable = allLocalAccounts[detectedTable] || [];

                                    return (
                                        <div key={pAcc.account_id} className="group relative bg-gray-50/50 dark:bg-white/5 border border-gray-200/50 dark:border-white/5 p-5 rounded-3xl transition-all hover:border-slate-500/30 hover:bg-white dark:hover:bg-slate-700/50">
                                            <div className="flex flex-col gap-4">
                                                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                                                    <div className="flex-1">
                                                        <div className="text-xs font-black uppercase tracking-widest text-slate-500 mb-1 flex items-center gap-2">
                                                            <div className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                                                            {pAcc.plaidInfo?.institution?.name} · {pAcc.type} · {pAcc.subtype}
                                                        </div>
                                                        <div className="text-lg font-bold text-gray-900 dark:text-white leading-tight">{pAcc.name}</div>
                                                        <div className="text-sm font-mono text-gray-400 mt-1 flex flex-wrap items-center gap-2">
                                                            <span>•••• {pAcc.mask || 'XXXX'}</span>
                                                            <span className="w-1 h-1 rounded-full bg-gray-300 dark:bg-gray-600" />
                                                            <span className="text-slate-600 dark:text-slate-400 font-bold">
                                                                ${(detectedTable === 'banking' ? (pAcc.balances.available ?? pAcc.balances.current) : pAcc.balances.current)?.toLocaleString('en-US', { minimumFractionDigits: 2 }) || '0.00'}
                                                            </span>
                                                            {detectedTable === 'banking' && pAcc.balances.available != null && pAcc.balances.available !== pAcc.balances.current && (
                                                                <span className="text-[11px] text-gray-400">
                                                                    (Available · Settled: ${pAcc.balances.current?.toLocaleString('en-US', { minimumFractionDigits: 2 })})
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                </div>

                                                <div className="flex flex-col md:flex-row gap-3">
                                                    <div className="md:w-48">
                                                        <label className="block text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1.5 ml-1">Category</label>
                                                        <select
                                                            value={detectedTable}
                                                            onChange={(e) => {
                                                                setTableOverrides({ ...tableOverrides, [pAcc.account_id]: e.target.value });
                                                                const newMappings = { ...mappings };
                                                                delete newMappings[pAcc.account_id];
                                                                setMappings(newMappings);
                                                            }}
                                                            className="w-full bg-white dark:bg-slate-900 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-sm font-medium focus:ring-2 focus:ring-slate-500/20 outline-none transition-all appearance-none cursor-pointer"
                                                        >
                                                            <option value="banking">{TABLE_LABELS.banking}</option>
                                                            <option value="credit_cards">{TABLE_LABELS.credit_cards}</option>
                                                            <option value="investments">{TABLE_LABELS.investments}</option>
                                                        </select>
                                                    </div>
                                                    <div className="flex-1">
                                                        <label className="block text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1.5 ml-1">Map to Dashboard</label>
                                                        <select
                                                            value={mappings[pAcc.account_id] || ''}
                                                            onChange={(e) => setMappings({ ...mappings, [pAcc.account_id]: e.target.value })}
                                                            className="w-full bg-white dark:bg-slate-900 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-xl px-4 py-2.5 text-sm font-medium focus:ring-2 focus:ring-slate-500/20 outline-none transition-all appearance-none cursor-pointer"
                                                        >
                                                            <option value="">Keep current mapping (unchanged)</option>
                                                            <option value="NEW">+ Create as New Account</option>
                                                            <option value="SKIP">Skip / Ignore</option>
                                                            {accountsForTable.length > 0 && (
                                                                <optgroup label={`Existing ${TABLE_LABELS[detectedTable]} Accounts`}>
                                                                    {accountsForTable.map((lAcc: any) => (
                                                                        <option key={lAcc.id} value={lAcc.id}>
                                                                            {lAcc.bank || lAcc.brokerage || lAcc.issuer} - {lAcc.name || lAcc.type}
                                                                        </option>
                                                                    ))}
                                                                </optgroup>
                                                            )}
                                                        </select>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })
                            ) : (
                                <div className="text-sm text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/5 rounded-2xl p-6 text-center">
                                    No accounts available to remap.
                                </div>
                            )}
                        </div>

                        <div className="shrink-0 p-6 sm:p-8 border-t border-gray-100 dark:border-white/5 bg-gray-50/30 dark:bg-black/10 flex justify-end gap-3">
                            <button
                                onClick={closeModal}
                                className="px-6 py-3 rounded-2xl text-sm font-bold text-gray-500 hover:bg-gray-100 dark:hover:bg-white/5 transition-all"
                            >
                                Close
                            </button>
                            {activeTab === 'remap' && (
                                <button
                                    onClick={confirmMapping}
                                    disabled={isLoading || Object.keys(mappings).length === 0}
                                    className="px-8 py-3 rounded-2xl text-sm font-black bg-slate-800 text-white hover:bg-slate-700 shadow-xl shadow-black/10 transition-all disabled:opacity-50 disabled:shadow-none flex items-center gap-2"
                                >
                                    {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                                    Update Mappings
                                </button>
                            )}
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </>
    );
};

// Suggest a clean default match keyword from a Plaid transaction
function suggestMatchKeyword(tx: { merchant_name?: string | null; name: string }): string {
    if (tx.merchant_name && tx.merchant_name.trim()) {
        return tx.merchant_name.trim();
    }
    // Strip trailing dates, reference numbers, DES:, ID:, etc. common in ACH strings
    const cleaned = tx.name
        .replace(/\bDES:.*$/i, '')
        .replace(/\bID:.*$/i, '')
        .replace(/\bINDN:.*$/i, '')
        .replace(/\bCO ID:.*$/i, '')
        .replace(/[#*]\d+/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    return cleaned || tx.name;
}

function addDaysToDateStr(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

/**
 * Computes the Plaid query window for checking transactions:
 * starts at the earlier of (1st of month - 5 days) or (today - 14 days),
 * and ends 3 days after today so next-business-day dated pending items aren't clipped.
 */
function getCheckingTransactionDateRange(todayStr: string) {
    const currentMonthPrefix = todayStr.slice(0, 7);
    const [yearNum, monthNum] = currentMonthPrefix.split('-').map(Number);
    const lookbackStart = new Date(Date.UTC(yearNum, monthNum - 1, 1));
    lookbackStart.setUTCDate(lookbackStart.getUTCDate() - 5);
    const monthLookbackStr = lookbackStart.toISOString().slice(0, 10);
    const twoWeeksAgoStr = addDaysToDateStr(todayStr, -14);
    const startDateStr = monthLookbackStr < twoWeeksAgoStr ? monthLookbackStr : twoWeeksAgoStr;
    const queryEndDateStr = addDaysToDateStr(todayStr, 3);
    return { startDateStr, queryEndDateStr, currentMonthPrefix };
}

function defaultCardMatchPattern(card: any, primaryBankName = ''): string {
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

function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function transactionMatchesPattern(tx: any, patternStr: string, defaultPatternStr?: string): boolean {
    const combinedPattern = [patternStr, defaultPatternStr]
        .filter(Boolean)
        .join(', ');
    if (!combinedPattern) return false;
    const haystacks = [
        tx.name || '',
        tx.merchant_name || '',
        tx.original_description || '',
    ].map((s: string) => s.toLowerCase());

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

function isDateValidForItem(txDate: string, item: any, currentMonthPrefix: string): boolean {
    const freq = (item.frequency || 'Monthly').toLowerCase();

    if (freq === 'yearly' || freq === 'biannual') {
        if (!item.due_date) return false;
        const diff = Math.abs(daysBetween(txDate, item.due_date));
        return diff <= 20;
    }

    if (txDate.startsWith(currentMonthPrefix)) {
        return true;
    }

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

function closestAmountDistance(item: any, txAmount: number): number {
    if (item.itemType === 'card') {
        const due = Number(item.payment_due) || 0;
        const bal = Number(item.current_balance) || 0;
        const candidates = [due, bal].filter(v => v > 0);
        if (candidates.length === 0) return Math.abs(txAmount);
        return Math.min(...candidates.map(c => Math.abs(c - txAmount)));
    }
    return Math.abs((Number(item.amount) || 0) - txAmount);
}

function getBillTargetMonth(bill: any, currentMonthPrefix: string): string {
    const freq = (bill.frequency || 'Monthly').toLowerCase();
    if ((freq === 'yearly' || freq === 'biannual') && bill.due_date) {
        return bill.due_date.slice(0, 7);
    }
    return currentMonthPrefix;
}

async function matchCheckingTransactionsCore(params: {
    client: any;
    rawTransactions: any[];
    checkingBills: any[];
    creditCards: any[];
    savedMappings: Record<string, string>;
    consumedTxIds: string[];
    currentMonthPrefix: string;
    primaryBankName?: string;
}) {
    const {
        client,
        rawTransactions,
        checkingBills,
        creditCards,
        savedMappings,
        consumedTxIds: initialConsumedTxIds,
        currentMonthPrefix,
        primaryBankName = '',
    } = params;

    const consumedTxIds = [...initialConsumedTxIds];
    const prevMonthPrefix = getMonthOffsetPrefix(currentMonthPrefix, -1);
    const { records: fetchedRecords, available: recordsAvailable } = await fetchPaymentRecordsSafe(client, prevMonthPrefix);
    const paymentRecords: PaymentRecord[] = [...fetchedRecords];

    const outflowTransactions = rawTransactions.filter((tx: any) => tx.amount > 0);
    const candidateTxs = [...outflowTransactions].sort((a: any, b: any) =>
        (b.date || '').localeCompare(a.date || '')
    );

    const matchedTxIdsThisRun = new Set<string>();

    // Upgrade any pending payment_records whose pending transaction just posted
    if (recordsAvailable) {
        for (const tx of candidateTxs) {
            if (!tx.pending && tx.pending_transaction_id) {
                const pendingMatch = paymentRecords.find(r => r.plaid_transaction_id === tx.pending_transaction_id);
                if (pendingMatch) {
                    const txDate = tx.authorized_date || tx.date;
                    const newAmount = Math.abs(Number(tx.amount));
                    const upgraded = await upgradePendingPaymentRecordSafe(client, tx.pending_transaction_id, {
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

    const allItems = [
        ...checkingBills.map((b: any) => ({ ...b, itemType: 'bill' as const, defaultPattern: b.name })),
        ...creditCards.map((c: any) => ({
            ...c,
            itemType: 'card' as const,
            defaultPattern: defaultCardMatchPattern(c, primaryBankName),
        })),
    ];

    const isItemSatisfiedForReservation = (item: any): boolean => {
        if (item.itemType === 'bill') {
            return isCyclePaidForChecklist(
                'bill',
                { id: item.id, paid: item.paid, dueDateIso: item.due_date, frequency: item.frequency },
                getBillTargetMonth(item, currentMonthPrefix),
                paymentRecords,
                recordsAvailable
            );
        }
        const hasCurrentRecord = Boolean(findPaymentRecord(paymentRecords, 'card', item.id, currentMonthPrefix));
        return recordsAvailable ? (hasCurrentRecord || item.paid) : item.paid;
    };

    const isItemEligibleForNewMatch = (item: any): boolean => {
        if (item.itemType === 'bill') {
            return !isCyclePaidForChecklist(
                'bill',
                { id: item.id, paid: item.paid, dueDateIso: item.due_date, frequency: item.frequency },
                getBillTargetMonth(item, currentMonthPrefix),
                paymentRecords,
                recordsAvailable
            );
        }
        if (!recordsAvailable) {
            return !item.paid;
        }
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

    const matched: any[] = [];
    const existingMatches: any[] = [];

    // 1. Reserve at most one transaction per already-paid item (closest amount match)
    for (const paidItem of paidItems) {
        const pattern = savedMappings[paidItem.id] || paidItem.plaid_match || paidItem.defaultPattern;
        const validTxsForPaidItem = candidateTxs.filter((tx: any) => {
            if (matchedTxIdsThisRun.has(tx.transaction_id)) return false;
            const txDate = tx.authorized_date || tx.date;
            return (
                isDateValidForItem(txDate, paidItem, currentMonthPrefix) &&
                transactionMatchesPattern(tx, pattern, paidItem.defaultPattern)
            );
        });

        if (validTxsForPaidItem.length > 0) {
            const alreadyConsumed = validTxsForPaidItem.find(
                (tx: any) =>
                    consumedTxIds.includes(tx.transaction_id) ||
                    (tx.pending_transaction_id && consumedTxIds.includes(tx.pending_transaction_id))
            );
            let chosenTx = alreadyConsumed;
            if (!chosenTx) {
                validTxsForPaidItem.sort(
                    (a: any, b: any) =>
                        closestAmountDistance(paidItem, a.amount) - closestAmountDistance(paidItem, b.amount)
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

    const newlyPaidIds = new Set<string>();
    const newlyPaidCycleKeys = new Set<string>();

    // 2. Match remaining transactions against eligible unpaid bills & cards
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
                    const { error: updateErr } = await client
                        .from('bills')
                        .update({ paid: true, amount: newAmount })
                        .eq('id', target.id);
                    billUpdateOk = !updateErr;
                }

                let recordOk = false;
                if (recordsAvailable) {
                    const newRecord: Omit<PaymentRecord, 'id'> = {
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
                    recordOk = await upsertPaymentRecordSafe(client, newRecord);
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
                    const { error: updateErr } = await client
                        .from('credit_cards')
                        .update({ paid: true })
                        .eq('id', target.id);
                    cardUpdateOk = !updateErr;
                }

                let recordOk = false;
                if (recordsAvailable) {
                    const newRecord: Omit<PaymentRecord, 'id'> = {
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
                    recordOk = await upsertPaymentRecordSafe(client, newRecord);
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

    const unmatchedTransactions = candidateTxs
        .filter((tx: any) => {
            return (
                !matchedTxIdsThisRun.has(tx.transaction_id) &&
                !consumedTxIds.includes(tx.transaction_id) &&
                !(tx.pending_transaction_id && consumedTxIds.includes(tx.pending_transaction_id))
            );
        })
        .map((tx: any) => ({
            transaction_id: tx.transaction_id,
            name: tx.name,
            merchant_name: tx.merchant_name || null,
            original_description: tx.original_description || null,
            amount: Math.abs(Number(tx.amount)),
            date: tx.date,
            pending: Boolean(tx.pending),
        }));

    const allRecentTransactions = [...rawTransactions]
        .sort((a: any, b: any) => (b.date || '').localeCompare(a.date || ''))
        .slice(0, 150)
        .map((tx: any) => ({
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

    return {
        matched,
        existingMatches,
        unmatchedTransactions,
        allRecentTransactions,
        consumedTxIds,
        newlyPaidIds,
        paymentRecords,
        recordsAvailable,
    };
}

export async function runScheduledPlaidSync(configOverride?: PlaidSyncConfig, client: any = supabase): Promise<{ syncedAt: string; matchedCount: number }> {
    const { config: loadedConfig, userId } = await loadPlaidSyncConfig(client);
    const config = configOverride || loadedConfig;
    const syncedAt = new Date().toISOString();
    const todayStr = toETDateString(new Date());

    if (config.autoSyncBalances) {
        try {
            await syncPlaidBalancesCore(config.bankingBalanceMode, client);
        } catch (err) {
            console.error('Scheduled balance sync error:', err);
        }
    }

    let matchedCount = 0;

    if (config.autoSyncBills) {
        try {
            const [bankingRes, billsRes, cardsRes, metaRes] = await Promise.all([
                client.from('banking').select('*').order('sort_order', { ascending: true }),
                client.from('bills').select('*').order('sort_order', { ascending: true }),
                client.from('credit_cards').select('*').order('sort_order', { ascending: true }),
                client.from('dashboard_metadata').select('*'),
            ]);

            const bankingRows = bankingRes.data || [];
            const linkedBankingRows = bankingRows.filter((b: any) => Boolean(b.plaid_access_token));
            const checkingBills = (billsRes.data || []).filter((b: any) => isCheckingBillSource(b.source, bankingRows));
            const creditCards = cardsRes.data || [];
            const metaRows = metaRes.data || [];

            const mappingsRow = metaRows.find((r: any) => r.key === 'checking_bill_mappings');
            const consumedTxRow = metaRows.find((r: any) => r.key === 'checking_matched_tx_ids');

            let savedMappings: Record<string, string> = {};
            if (mappingsRow?.value) {
                try {
                    savedMappings = JSON.parse(mappingsRow.value);
                } catch {
                    savedMappings = {};
                }
            }

            let consumedTxIds: string[] = [];
            if (consumedTxRow?.value) {
                try {
                    consumedTxIds = JSON.parse(consumedTxRow.value);
                } catch {
                    consumedTxIds = [];
                }
            }

            for (const bill of checkingBills) {
                if (bill.plaid_match && !savedMappings[bill.id]) savedMappings[bill.id] = bill.plaid_match;
            }
            for (const card of creditCards) {
                if (card.plaid_match && !savedMappings[card.id]) savedMappings[card.id] = card.plaid_match;
            }

            const primaryCheckingAccount =
                linkedBankingRows.find((b: any) => /checking/i.test(b.name || '')) ||
                linkedBankingRows[0];

            if (primaryCheckingAccount?.plaid_access_token) {
                const { startDateStr, queryEndDateStr, currentMonthPrefix } = getCheckingTransactionDateRange(todayStr);

                const payload = {
                    action: 'get_transactions',
                    access_token: primaryCheckingAccount.plaid_access_token,
                    account_id: primaryCheckingAccount.plaid_account_id || undefined,
                    start_date: startDateStr,
                    end_date: queryEndDateStr,
                    refresh: true,
                };

                let txResponse = await fetch('/api/plaid/sync-bills', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });

                const contentType = txResponse.headers.get('content-type') || '';
                if (!txResponse.ok || !contentType.includes('application/json')) {
                    txResponse = await fetch('/api/plaid/get-balances', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                }

                const txData = await txResponse.json();
                if (!txData.error) {
                    const rawTransactions = txData.transactions || [];
                    const {
                        matched,
                        existingMatches,
                        unmatchedTransactions,
                        allRecentTransactions,
                        consumedTxIds: nextConsumedTxIds,
                    } = await matchCheckingTransactionsCore({
                        client,
                        rawTransactions,
                        checkingBills,
                        creditCards,
                        savedMappings,
                        consumedTxIds,
                        currentMonthPrefix,
                        primaryBankName: primaryCheckingAccount.bank || '',
                    });

                    matchedCount = matched.length;

                    if (userId) {
                        await client.from('dashboard_metadata').upsert(
                            {
                                user_id: userId,
                                key: 'checking_last_sync_snapshot',
                                value: JSON.stringify({
                                    syncedAt,
                                    dateRange: { startDate: startDateStr, endDate: todayStr, currentMonth: currentMonthPrefix },
                                    matched,
                                    existingMatches,
                                    unmatchedTransactions,
                                    allRecentTransactions,
                                }),
                                updated_at: syncedAt,
                            },
                            { onConflict: 'user_id,key' }
                        );

                        await client.from('dashboard_metadata').upsert(
                            {
                                user_id: userId,
                                key: 'checking_matched_tx_ids',
                                value: JSON.stringify(Array.from(new Set(nextConsumedTxIds)).slice(-500)),
                                updated_at: syncedAt,
                            },
                            { onConflict: 'user_id,key' }
                        );

                        if (matchedCount > 0) {
                            await client.from('dashboard_metadata').upsert(
                                {
                                    user_id: userId,
                                    key: 'last_updated',
                                    value: `Plaid auto-sync (${matchedCount} item${matchedCount === 1 ? '' : 's'} paid)`,
                                    updated_at: syncedAt,
                                },
                                { onConflict: 'user_id,key' }
                            );
                        }
                    }
                }
            }
        } catch (err) {
            console.error('Scheduled checking bill sync error:', err);
        }
    }

    const updatedConfig: PlaidSyncConfig = {
        ...config,
        lastSyncAt: syncedAt,
        lastAutoRunDate: todayStr,
    };
    await savePlaidSyncConfig(updatedConfig, userId, client);

    return { syncedAt, matchedCount };
}

export const SyncCheckingBills: React.FC<{ onSuccess: () => void; variant?: 'button' | 'card' }> = ({
    onSuccess,
    variant = 'card',
}) => {
    const [isSyncing, setIsSyncing] = useState(false);
    const [isOpening, setIsOpening] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [modalOpen, setModalOpen] = useState(false);
    const [activeTab, setActiveTab] = useState<'sync' | 'transactions'>('sync');
    const [txSearch, setTxSearch] = useState('');
    const [syncResult, setSyncResult] = useState<any>(null);

    const [txToTarget, setTxToTarget] = useState<Record<string, string>>({});
    const [txKeywords, setTxKeywords] = useState<Record<string, string>>({});
    const [txBillingMonths, setTxBillingMonths] = useState<Record<string, string>>({});

    useEffect(() => {
        if (!modalOpen) return;
        const prevBodyOverflow = document.body.style.overflow;
        const prevHtmlOverflow = document.documentElement.style.overflow;
        document.body.style.overflow = 'hidden';
        document.documentElement.style.overflow = 'hidden';
        return () => {
            document.body.style.overflow = prevBodyOverflow;
            document.documentElement.style.overflow = prevHtmlOverflow;
        };
    }, [modalOpen]);

    // Open modal immediately using cached snapshot from dashboard_metadata without calling Plaid
    const openModal = async () => {
        setIsOpening(true);
        try {
            const currentMonthPrefix = getCurrentMonthPrefix();
            const prevMonthPrefix = getMonthOffsetPrefix(currentMonthPrefix, -1);
            const [bankingRes, billsRes, cardsRes, metaRes, userRes, paymentRecordsRes] = await Promise.all([
                supabase.from('banking').select('*').order('sort_order', { ascending: true }),
                supabase.from('bills').select('*').order('sort_order', { ascending: true }),
                supabase.from('credit_cards').select('*').order('sort_order', { ascending: true }),
                supabase.from('dashboard_metadata').select('*'),
                supabase.auth.getUser(),
                fetchPaymentRecordsSafe(supabase, prevMonthPrefix),
            ]);

            const bankingRows = bankingRes.data || [];
            const checkingBills = (billsRes.data || []).filter((b: any) => isCheckingBillSource(b.source, bankingRows));
            const creditCards = cardsRes.data || [];
            const metaRows = metaRes.data || [];
            const paymentRecords = paymentRecordsRes.records;
            const recordsAvailable = paymentRecordsRes.available;
            const currentUserId = userRes.data?.user?.id || metaRows.find((r: any) => r.user_id)?.user_id || null;

            const mappingsRow = metaRows.find((r: any) => r.key === 'checking_bill_mappings');
            const consumedTxRow = metaRows.find((r: any) => r.key === 'checking_matched_tx_ids');
            const ignoredTxRow = metaRows.find((r: any) => r.key === 'checking_ignored_tx_ids');
            const snapshotRow = metaRows.find((r: any) => r.key === 'checking_last_sync_snapshot');

            let savedMappings: Record<string, string> = {};
            if (mappingsRow?.value) {
                try {
                    savedMappings = JSON.parse(mappingsRow.value);
                } catch {
                    savedMappings = {};
                }
            }

            let consumedTxIds: string[] = [];
            if (consumedTxRow?.value) {
                try {
                    consumedTxIds = JSON.parse(consumedTxRow.value);
                } catch {
                    consumedTxIds = [];
                }
            }

            let ignoredTxIds: string[] = [];
            if (ignoredTxRow?.value) {
                try {
                    ignoredTxIds = JSON.parse(ignoredTxRow.value);
                } catch {
                    ignoredTxIds = [];
                }
            }

            let snapshot: any = null;
            if (snapshotRow?.value) {
                try {
                    snapshot = JSON.parse(snapshotRow.value);
                } catch {
                    snapshot = null;
                }
            }

            for (const bill of checkingBills) {
                if (bill.plaid_match && !savedMappings[bill.id]) {
                    savedMappings[bill.id] = bill.plaid_match;
                }
            }
            for (const card of creditCards) {
                if (card.plaid_match && !savedMappings[card.id]) {
                    savedMappings[card.id] = card.plaid_match;
                }
            }

            const cachedUnmatched = Array.isArray(snapshot?.unmatchedTransactions)
                ? snapshot.unmatchedTransactions.filter(
                      (tx: any) => !consumedTxIds.includes(tx.transaction_id)
                  )
                : [];

            const unpaidCheckingBills = checkingBills
                .filter((b: any) =>
                    !isCyclePaidForChecklist(
                        'bill',
                        { id: b.id, paid: b.paid, dueDateIso: b.due_date, frequency: b.frequency },
                        getBillTargetMonth(b, currentMonthPrefix),
                        paymentRecords,
                        recordsAvailable
                    )
                )
                .map((b: any) => ({
                    ...b,
                    plaid_match: savedMappings[b.id] || b.plaid_match || '',
                }));

            const unpaidCreditCards = creditCards
                .filter((c: any) => {
                    if (!recordsAvailable) return !c.paid;
                    const hasCurrent = Boolean(findPaymentRecord(paymentRecords, 'card', c.id, currentMonthPrefix));
                    const activeDueMonth = c.due_date ? c.due_date.slice(0, 7) : null;
                    const activePaid = Boolean(
                        c.paid || (activeDueMonth && findPaymentRecord(paymentRecords, 'card', c.id, activeDueMonth))
                    );
                    return !hasCurrent || !activePaid;
                })
                .map((c: any) => ({
                    ...c,
                    plaid_match: savedMappings[c.id] || c.plaid_match || '',
                }));

            setSyncResult({
                status: 'ok',
                isCachedSnapshot: true,
                syncedAt: snapshot?.syncedAt || snapshotRow?.updated_at || null,
                dateRange: snapshot?.dateRange || null,
                matched: Array.isArray(snapshot?.matched) ? snapshot.matched : [],
                existingMatches: Array.isArray(snapshot?.existingMatches) ? snapshot.existingMatches : [],
                unmatchedTransactions: cachedUnmatched,
                allRecentTransactions: Array.isArray(snapshot?.allRecentTransactions)
                    ? snapshot.allRecentTransactions
                    : [],
                unpaidCheckingBills,
                unpaidCreditCards,
                allCheckingBills: checkingBills,
                allCreditCards: creditCards,
                mappings: savedMappings,
                consumedTxIds,
                ignoredTxIds,
                currentUserId,
            });
            setTxToTarget({});
            setTxKeywords({});
            setTxBillingMonths({});
            setModalOpen(true);
        } catch (error: any) {
            console.error('Error loading cached checking modal data:', error);
            setSyncResult({
                error: error?.message || 'Unexpected error loading checking sync history.',
            });
            setModalOpen(true);
        } finally {
            setIsOpening(false);
        }
    };

    const runSync = async () => {
        setIsSyncing(true);
        try {
            const [bankingRes, billsRes, cardsRes, metaRes, userRes] = await Promise.all([
                supabase.from('banking').select('*').order('sort_order', { ascending: true }),
                supabase.from('bills').select('*').order('sort_order', { ascending: true }),
                supabase.from('credit_cards').select('*').order('sort_order', { ascending: true }),
                supabase.from('dashboard_metadata').select('*'),
                supabase.auth.getUser(),
            ]);

            const bankingRows = bankingRes.data || [];
            const linkedBankingRows = bankingRows.filter((b: any) => Boolean(b.plaid_access_token));
            const checkingBills = (billsRes.data || []).filter((b: any) => isCheckingBillSource(b.source, bankingRows));
            let creditCards = cardsRes.data || [];
            const metaRows = metaRes.data || [];
            const currentUserId = userRes.data?.user?.id || metaRows.find((r: any) => r.user_id)?.user_id || null;

            const mappingsRow = metaRows.find((r: any) => r.key === 'checking_bill_mappings');
            const consumedTxRow = metaRows.find((r: any) => r.key === 'checking_matched_tx_ids');
            const ignoredTxRow = metaRows.find((r: any) => r.key === 'checking_ignored_tx_ids');
            const syncConfigRow = metaRows.find((r: any) => r.key === 'plaid_sync_config');

            let syncConfig: PlaidSyncConfig = { ...DEFAULT_PLAID_SYNC_CONFIG };
            if (syncConfigRow?.value) {
                try {
                    syncConfig = { ...DEFAULT_PLAID_SYNC_CONFIG, ...JSON.parse(syncConfigRow.value) };
                } catch {
                    syncConfig = { ...DEFAULT_PLAID_SYNC_CONFIG };
                }
            }

            let savedMappings: Record<string, string> = {};
            if (mappingsRow?.value) {
                try {
                    savedMappings = JSON.parse(mappingsRow.value);
                } catch {
                    savedMappings = {};
                }
            }

            let consumedTxIds: string[] = [];
            if (consumedTxRow?.value) {
                try {
                    consumedTxIds = JSON.parse(consumedTxRow.value);
                } catch {
                    consumedTxIds = [];
                }
            }

            let ignoredTxIds: string[] = [];
            if (ignoredTxRow?.value) {
                try {
                    ignoredTxIds = JSON.parse(ignoredTxRow.value);
                } catch {
                    ignoredTxIds = [];
                }
            }

            for (const bill of checkingBills) {
                if (bill.plaid_match && !savedMappings[bill.id]) {
                    savedMappings[bill.id] = bill.plaid_match;
                }
            }
            for (const card of creditCards) {
                if (card.plaid_match && !savedMappings[card.id]) {
                    savedMappings[card.id] = card.plaid_match;
                }
            }

            setActiveTab('sync');

            const primaryCheckingAccount =
                linkedBankingRows.find((b: any) => /checking/i.test(b.name || '')) ||
                linkedBankingRows[0];

            if (!primaryCheckingAccount || !primaryCheckingAccount.plaid_access_token) {
                setSyncResult({
                    status: 'no_linked_account',
                    message: 'No Plaid-linked checking account found in the Banking table. Please link your Checking account with Plaid first.',
                    matched: [],
                    unmatchedTransactions: [],
                    unpaidCheckingBills: checkingBills.filter((b: any) => !b.paid),
                    unpaidCreditCards: creditCards.filter((c: any) => !c.paid),
                    allCheckingBills: checkingBills,
                    allCreditCards: creditCards,
                    mappings: savedMappings,
                    consumedTxIds,
                    currentUserId,
                });
                setModalOpen(true);
                return;
            }

            const todayStr = toETDateString(new Date());
            const { startDateStr, queryEndDateStr, currentMonthPrefix } = getCheckingTransactionDateRange(todayStr);

            const payload = {
                action: 'get_transactions',
                access_token: primaryCheckingAccount.plaid_access_token,
                account_id: primaryCheckingAccount.plaid_account_id || undefined,
                start_date: startDateStr,
                end_date: queryEndDateStr,
                refresh: true,
            };

            let txResponse = await fetch('/api/plaid/sync-bills', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            const contentType = txResponse.headers.get('content-type') || '';
            if (!txResponse.ok || !contentType.includes('application/json')) {
                txResponse = await fetch('/api/plaid/get-balances', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
            }

            const txData = await txResponse.json();
            if (txData.error) {
                const errObj = txData.error;
                const errMsg =
                    errObj?.error_code === 'PRODUCT_NOT_READY'
                        ? 'Plaid is still preparing your initial checking transaction history (PRODUCT_NOT_READY). Please wait about 60 seconds and run sync again.'
                        : errObj?.error_message || (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
                setSyncResult({
                    error: errMsg,
                    dateRange: { startDate: startDateStr, endDate: todayStr },
                    allCheckingBills: checkingBills,
                    allCreditCards: creditCards,
                    mappings: savedMappings,
                    consumedTxIds,
                    currentUserId,
                });
                setModalOpen(true);
                return;
            }

            const rawTransactions = txData.transactions || [];

            if (syncConfig.autoSyncBalances) {
                try {
                    await syncPlaidBalancesCore(syncConfig.bankingBalanceMode);
                    const { data: refreshedCards } = await supabase
                        .from('credit_cards')
                        .select('*')
                        .order('sort_order', { ascending: true });
                    if (refreshedCards) {
                        creditCards = refreshedCards;
                    }
                } catch (balErr) {
                    console.error('Error syncing Plaid balances during checking sync:', balErr);
                }
            } else if (Array.isArray(txData.accounts)) {
                const checkingPlaidAcc =
                    txData.accounts.find((a: any) => a.account_id === primaryCheckingAccount.plaid_account_id) ||
                    txData.accounts[0];
                if (checkingPlaidAcc?.balances) {
                    await supabase
                        .from('banking')
                        .update({
                            balance: getBankingBalance(checkingPlaidAcc, syncConfig.bankingBalanceMode),
                            last_plaid_sync: new Date().toISOString(),
                        })
                        .eq('id', primaryCheckingAccount.id);
                }
            }

            const {
                matched,
                existingMatches,
                unmatchedTransactions,
                allRecentTransactions,
                consumedTxIds: nextConsumedTxIds,
                newlyPaidIds,
                paymentRecords,
                recordsAvailable,
            } = await matchCheckingTransactionsCore({
                client: supabase,
                rawTransactions,
                checkingBills,
                creditCards,
                savedMappings,
                consumedTxIds,
                currentMonthPrefix,
                primaryBankName: primaryCheckingAccount.bank || '',
            });

            consumedTxIds = nextConsumedTxIds;

            const syncedAtIso = new Date().toISOString();

            if (currentUserId) {
                const nextConfig: PlaidSyncConfig = {
                    ...syncConfig,
                    lastSyncAt: syncedAtIso,
                };
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'plaid_sync_config',
                        value: JSON.stringify(nextConfig),
                        updated_at: syncedAtIso,
                    },
                    { onConflict: 'user_id,key' }
                );

                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'checking_matched_tx_ids',
                        value: JSON.stringify(Array.from(new Set(consumedTxIds)).slice(-500)),
                        updated_at: syncedAtIso,
                    },
                    { onConflict: 'user_id,key' }
                );

                if (matched.length > 0) {
                    await supabase.from('dashboard_metadata').upsert(
                        {
                            user_id: currentUserId,
                            key: 'last_updated',
                            value: `Plaid checking sync (${matched.length} item${matched.length === 1 ? '' : 's'} paid)`,
                            updated_at: syncedAtIso,
                        },
                        { onConflict: 'user_id,key' }
                    );
                }

                const snapshotPayload = {
                    syncedAt: syncedAtIso,
                    dateRange: {
                        startDate: startDateStr,
                        endDate: todayStr,
                        currentMonth: currentMonthPrefix,
                    },
                    matched,
                    existingMatches,
                    unmatchedTransactions,
                    allRecentTransactions,
                };
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'checking_last_sync_snapshot',
                        value: JSON.stringify(snapshotPayload),
                        updated_at: syncedAtIso,
                    },
                    { onConflict: 'user_id,key' }
                );
            }

            const remainingUnpaidCheckingBills = checkingBills
                .filter((b: any) =>
                    !newlyPaidIds.has(b.id) &&
                    !isCyclePaidForChecklist(
                        'bill',
                        { id: b.id, paid: b.paid, dueDateIso: b.due_date, frequency: b.frequency },
                        getBillTargetMonth(b, currentMonthPrefix),
                        paymentRecords,
                        recordsAvailable
                    )
                )
                .map((b: any) => ({
                    ...b,
                    plaid_match: savedMappings[b.id] || b.plaid_match || '',
                }));

            const remainingUnpaidCards = creditCards
                .filter((c: any) => {
                    if (newlyPaidIds.has(c.id)) return false;
                    if (!recordsAvailable) return !c.paid;
                    const hasCurrent = Boolean(findPaymentRecord(paymentRecords, 'card', c.id, currentMonthPrefix));
                    const activeDueMonth = c.due_date ? c.due_date.slice(0, 7) : null;
                    const activePaid = Boolean(
                        c.paid || (activeDueMonth && findPaymentRecord(paymentRecords, 'card', c.id, activeDueMonth))
                    );
                    return !hasCurrent || !activePaid;
                })
                .map((c: any) => ({
                    ...c,
                    plaid_match: savedMappings[c.id] || c.plaid_match || '',
                }));

            setSyncResult({
                status: 'ok',
                isCachedSnapshot: false,
                syncedAt: syncedAtIso,
                dateRange: { startDate: startDateStr, endDate: todayStr, currentMonth: currentMonthPrefix },
                matched,
                existingMatches,
                unmatchedTransactions,
                allRecentTransactions,
                unpaidCheckingBills: remainingUnpaidCheckingBills,
                unpaidCreditCards: remainingUnpaidCards,
                allCheckingBills: checkingBills.map((b: any) => ({
                    ...b,
                    paid: b.paid || newlyPaidIds.has(b.id),
                })),
                allCreditCards: creditCards.map((c: any) => ({
                    ...c,
                    paid: c.paid || newlyPaidIds.has(c.id),
                })),
                mappings: savedMappings,
                consumedTxIds,
                ignoredTxIds,
                currentUserId,
            });
            setTxToTarget({});
            setTxKeywords({});
            setTxBillingMonths({});
            setModalOpen(true);
            onSuccess();
        } catch (error: any) {
            console.error('Error syncing checking bills:', error);
            setSyncResult({
                error: error?.message || 'Unexpected error syncing checking bills.',
            });
            setModalOpen(true);
        } finally {
            setIsSyncing(false);
        }
    };

    const handleSelectTargetForTx = (tx: any, targetValue: string) => {
        const nextMap = { ...txToTarget };
        const nextKw = { ...txKeywords };
        const nextMonths = { ...txBillingMonths };
        if (!targetValue) {
            delete nextMap[tx.transaction_id];
            delete nextKw[tx.transaction_id];
            delete nextMonths[tx.transaction_id];
        } else {
            nextMap[tx.transaction_id] = targetValue;
            if (!nextKw[tx.transaction_id]) {
                nextKw[tx.transaction_id] = suggestMatchKeyword(tx);
            }
            const [targetType, itemId] = targetValue.split(':');
            const currentMonthPrefix = getCurrentMonthPrefix();
            const txDate = tx?.authorized_date || tx?.date || toETDateString();
            if (targetType === 'card') {
                const cardObj = (syncResult?.allCreditCards || []).find((c: any) => c.id === itemId);
                const resolved = resolvePaymentBillingMonth(
                    {
                        itemType: 'card',
                        due_date: cardObj?.due_date || null,
                        last_statement_issue_date: cardObj?.last_statement_issue_date || null,
                    },
                    txDate,
                    currentMonthPrefix
                );
                nextMonths[tx.transaction_id] = resolved.billingMonth;
            } else {
                const billObj = (syncResult?.allCheckingBills || []).find((b: any) => b.id === itemId);
                const resolved = resolvePaymentBillingMonth(
                    {
                        itemType: 'bill',
                        due_date: billObj?.due_date || null,
                        frequency: billObj?.frequency || 'Monthly',
                    },
                    txDate,
                    currentMonthPrefix
                );
                nextMonths[tx.transaction_id] = resolved.billingMonth;
            }
        }
        setTxToTarget(nextMap);
        setTxKeywords(nextKw);
        setTxBillingMonths(nextMonths);
    };

    const saveLearnedMappings = async () => {
        const selectedEntries = Object.entries(txToTarget).filter(([, val]) => Boolean(val));
        if (selectedEntries.length === 0) return;

        setIsSaving(true);
        try {
            const nextMappings: Record<string, string> = { ...(syncResult?.mappings || {}) };
            const nextConsumed: string[] = [...(syncResult?.consumedTxIds || [])];
            const currentUserId = syncResult?.currentUserId;
            const currentMonthPrefix = getCurrentMonthPrefix();
            const allCards = syncResult?.allCreditCards || [];
            const allBills = syncResult?.allCheckingBills || [];

            for (const [txId, targetVal] of selectedEntries) {
                const [targetType, itemId] = targetVal.split(':');
                const tx = (syncResult?.unmatchedTransactions || []).find((t: any) => t.transaction_id === txId);
                const cleanMatch = (txKeywords[txId] || (tx ? suggestMatchKeyword(tx) : '')).trim();
                if (cleanMatch) {
                    nextMappings[itemId] = cleanMatch;
                }

                const numericAmount = tx ? Math.abs(Number(tx.amount)) : 0;
                const txDate = tx?.authorized_date || tx?.date || toETDateString();

                if (targetType === 'card') {
                    const cardObj = allCards.find((c: any) => c.id === itemId);
                    const resolved = resolvePaymentBillingMonth(
                        {
                            itemType: 'card',
                            due_date: cardObj?.due_date || null,
                            last_statement_issue_date: cardObj?.last_statement_issue_date || null,
                        },
                        txDate,
                        currentMonthPrefix
                    );
                    const billingMonth = txBillingMonths[txId] || resolved.billingMonth;
                    const cardDueMonth = cardObj?.due_date ? String(cardObj.due_date).slice(0, 7) : null;
                    const forDueDate = cardDueMonth === billingMonth ? cardObj.due_date : null;

                    await upsertPaymentRecordSafe(supabase, {
                        item_type: 'card',
                        item_id: itemId,
                        billing_month: billingMonth,
                        for_due_date: forDueDate,
                        amount_paid: numericAmount,
                        paid_date: txDate,
                        pending: Boolean(tx?.pending),
                        source: 'bank_tx',
                        plaid_transaction_id: tx?.transaction_id || null,
                        plaid_pending_transaction_id: tx?.pending_transaction_id || null,
                    });

                    if (!cardDueMonth || cardDueMonth === billingMonth) {
                        await supabase.from('credit_cards').update({ paid: true }).eq('id', itemId);
                    }
                    try {
                        await supabase.from('credit_cards').update({ plaid_match: cleanMatch || null }).eq('id', itemId);
                    } catch {
                        // Ignore if plaid_match column is not added yet
                    }
                } else {
                    const billObj = allBills.find((b: any) => b.id === itemId);
                    const resolved = resolvePaymentBillingMonth(
                        {
                            itemType: 'bill',
                            due_date: billObj?.due_date || null,
                            frequency: billObj?.frequency || 'Monthly',
                        },
                        txDate,
                        currentMonthPrefix
                    );
                    const billingMonth = txBillingMonths[txId] || resolved.billingMonth;
                    const billDueMonth = billObj?.due_date ? String(billObj.due_date).slice(0, 7) : null;
                    const forDueDate = billDueMonth === billingMonth ? billObj.due_date : null;

                    await upsertPaymentRecordSafe(supabase, {
                        item_type: 'bill',
                        item_id: itemId,
                        billing_month: billingMonth,
                        for_due_date: forDueDate,
                        amount_paid: numericAmount,
                        paid_date: txDate,
                        pending: Boolean(tx?.pending),
                        source: 'bank_tx',
                        plaid_transaction_id: tx?.transaction_id || null,
                        plaid_pending_transaction_id: tx?.pending_transaction_id || null,
                    });

                    const billTargetMonth = billObj ? getBillTargetMonth(billObj, currentMonthPrefix) : currentMonthPrefix;
                    if (billingMonth === billTargetMonth) {
                        const billUpdate: any = { paid: true };
                        if (tx) {
                            billUpdate.amount = numericAmount;
                        }
                        await supabase.from('bills').update(billUpdate).eq('id', itemId);
                    }
                    try {
                        await supabase.from('bills').update({ plaid_match: cleanMatch || null }).eq('id', itemId);
                    } catch {
                        // Ignore if plaid_match column is not added yet
                    }
                }

                if (txId && !nextConsumed.includes(txId)) {
                    nextConsumed.push(txId);
                }
            }

            if (currentUserId) {
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'checking_bill_mappings',
                        value: JSON.stringify(nextMappings),
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'user_id,key' }
                );
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'checking_matched_tx_ids',
                        value: JSON.stringify(nextConsumed.slice(-300)),
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'user_id,key' }
                );
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'last_updated',
                        value: 'Plaid checking bill & card learning update',
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'user_id,key' }
                );
            }

            setModalOpen(false);
            setSyncResult(null);
            setTxToTarget({});
            setTxKeywords({});
            setTxBillingMonths({});
            onSuccess();
        } catch (error: any) {
            console.error('Error saving checking mappings:', error);
            alert(`Error saving mappings: ${error.message || 'Unknown error'}`);
        } finally {
            setIsSaving(false);
        }
    };

    const toggleIgnoreTransaction = async (txId: string, ignore: boolean) => {
        if (!txId || !syncResult) return;
        const prevIgnored: string[] = Array.isArray(syncResult.ignoredTxIds) ? syncResult.ignoredTxIds : [];
        const nextIgnored = ignore
            ? Array.from(new Set([...prevIgnored, txId])).slice(-500)
            : prevIgnored.filter(id => id !== txId);

        if (ignore && txToTarget[txId]) {
            const nextMap = { ...txToTarget };
            const nextKw = { ...txKeywords };
            const nextMonths = { ...txBillingMonths };
            delete nextMap[txId];
            delete nextKw[txId];
            delete nextMonths[txId];
            setTxToTarget(nextMap);
            setTxKeywords(nextKw);
            setTxBillingMonths(nextMonths);
        }

        setSyncResult((prev: any) => (prev ? { ...prev, ignoredTxIds: nextIgnored } : prev));

        const currentUserId = syncResult?.currentUserId;
        if (currentUserId) {
            try {
                await supabase.from('dashboard_metadata').upsert(
                    {
                        user_id: currentUserId,
                        key: 'checking_ignored_tx_ids',
                        value: JSON.stringify(nextIgnored),
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'user_id,key' }
                );
            } catch (err) {
                console.error('Error saving ignored transaction IDs:', err);
            }
        }
    };

    const selectedCount = Object.values(txToTarget).filter(Boolean).length;
    const totalUnpaidTargets =
        (syncResult?.unpaidCheckingBills?.length || 0) + (syncResult?.unpaidCreditCards?.length || 0);

    const matchedItemMap = useMemo(() => {
        const map: Record<string, string> = {};
        (syncResult?.matched || []).forEach((m: any) => {
            if (m.transaction_id && m.bill_name) map[m.transaction_id] = m.bill_name;
        });
        (syncResult?.existingMatches || []).forEach((m: any) => {
            if (m.transaction_id && m.bill_name) map[m.transaction_id] = m.bill_name;
        });
        return map;
    }, [syncResult?.matched, syncResult?.existingMatches]);

    const ignoredTxSet = useMemo(
        () => new Set<string>(syncResult?.ignoredTxIds || []),
        [syncResult?.ignoredTxIds]
    );

    const activeUnmatchedTransactions = useMemo(
        () => (syncResult?.unmatchedTransactions || []).filter((tx: any) => !ignoredTxSet.has(tx.transaction_id)),
        [syncResult?.unmatchedTransactions, ignoredTxSet]
    );

    const ignoredUnmatchedTransactions = useMemo(
        () => (syncResult?.unmatchedTransactions || []).filter((tx: any) => ignoredTxSet.has(tx.transaction_id)),
        [syncResult?.unmatchedTransactions, ignoredTxSet]
    );

    const filteredRecentTransactions = (syncResult?.allRecentTransactions || []).filter((tx: any) => {
        if (!txSearch.trim()) return true;
        const q = txSearch.trim().toLowerCase();
        return (
            String(tx.name || '').toLowerCase().includes(q) ||
            String(tx.merchant_name || '').toLowerCase().includes(q) ||
            String(tx.original_description || '').toLowerCase().includes(q) ||
            String(tx.date || '').toLowerCase().includes(q) ||
            String(Math.abs(Number(tx.amount || 0)).toFixed(2)).includes(q)
        );
    });

    return (
        <>
            {variant === 'card' ? (
                <button
                    onClick={openModal}
                    disabled={isOpening || isSyncing}
                    className="w-full overflow-hidden bg-gradient-to-br from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 border border-emerald-400/20 p-4 sm:p-5 rounded-3xl shadow-lg shadow-emerald-500/25 hover:shadow-xl transition-all text-left flex flex-col justify-between h-full group disabled:opacity-50 text-white"
                    title="Open checking transactions & bill matching modal (without triggering a live sync)"
                >
                    <div className="flex items-center gap-2 mb-2 w-full justify-between">
                        <div className="flex items-center gap-1.5 min-w-0">
                            <div className="w-2 h-2 flex-shrink-0 rounded-full bg-white shadow-[0_0_8px_rgba(255,255,255,0.8)] group-hover:animate-pulse" />
                            <span className="text-[10px] font-black uppercase tracking-[0.15em] text-emerald-100 truncate">
                                Checking Auto-Pay
                            </span>
                        </div>
                        {isOpening || isSyncing ? (
                            <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin text-emerald-100" />
                        ) : (
                            <CheckCircle2 className="w-4 h-4 flex-shrink-0 text-emerald-100 group-hover:scale-110 transition-transform" />
                        )}
                    </div>
                    <div className="flex flex-col mt-3 cursor-pointer">
                        <span className="text-2xl sm:text-3xl font-black leading-none text-white transition-colors">
                            {isOpening || isSyncing ? '...' : 'Sync'}
                        </span>
                        <span className="text-[11px] font-bold text-emerald-100 uppercase tracking-wider mt-1">
                            Bills & Cards
                        </span>
                    </div>
                </button>
            ) : (
                <button
                    onClick={openModal}
                    disabled={isOpening || isSyncing}
                    className="flex items-center bg-emerald-600/90 hover:bg-emerald-500 text-white px-5 py-2.5 rounded-xl text-sm font-bold tracking-wide shadow-lg shadow-emerald-500/30 transition-all disabled:opacity-50"
                    title="Open checking transactions & bill matching modal"
                >
                    {isOpening || isSyncing ? (
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    ) : (
                        <RefreshCw className="w-4 h-4 mr-2" />
                    )}
                    {isOpening ? 'Opening...' : isSyncing ? 'Checking Sync...' : 'Sync Bills & Cards'}
                </button>
            )}

            {modalOpen && syncResult && createPortal(
                <div
                    className="fixed inset-0 bg-slate-900/60 backdrop-blur-md z-[60] flex items-center justify-center p-4 overscroll-contain text-gray-900 dark:text-white"
                    onClick={() => setModalOpen(false)}
                >
                    <div
                        className="bg-white dark:bg-slate-800 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-[2.5rem] shadow-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[90vh] overscroll-contain"
                        onClick={e => e.stopPropagation()}
                    >
                        {/* Header */}
                        <div className="shrink-0 p-6 sm:p-7 border-b border-gray-100 dark:border-white/5 flex flex-col gap-4 bg-emerald-50/30 dark:bg-emerald-500/5">
                            <div className="flex items-start justify-between gap-4">
                                <div>
                                    <h3 className="text-xl sm:text-2xl font-black tracking-tight text-gray-900 dark:text-white">
                                        Checking → Bills & Credit Cards Sync
                                    </h3>
                                    <p className="text-xs sm:text-sm text-gray-500 dark:text-gray-400 mt-1">
                                        {syncResult.dateRange
                                            ? `Checking transactions from ${syncResult.dateRange.startDate} to ${syncResult.dateRange.endDate} (includes pending)`
                                            : 'Match primary checking transactions to Checking bills and Credit Cards'}
                                        {syncResult.syncedAt && (
                                            <span className="ml-2 text-emerald-600 dark:text-emerald-400 font-semibold">
                                                · Last synced{' '}
                                                {new Date(syncResult.syncedAt).toLocaleString('en-US', {
                                                    month: 'short',
                                                    day: 'numeric',
                                                    hour: 'numeric',
                                                    minute: '2-digit',
                                                })}
                                            </span>
                                        )}
                                    </p>
                                </div>
                                <div className="flex items-center gap-2 flex-shrink-0">
                                    <button
                                        type="button"
                                        onClick={runSync}
                                        disabled={isSyncing}
                                        className="flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider bg-emerald-600 hover:bg-emerald-500 text-white shadow-md shadow-emerald-500/25 transition-all disabled:opacity-50"
                                        title="Fetch latest transactions from your checking account via Plaid now"
                                    >
                                        {isSyncing ? (
                                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                        ) : (
                                            <RefreshCw className="w-3.5 h-3.5" />
                                        )}
                                        {isSyncing ? 'Syncing Plaid...' : 'Run Sync Now'}
                                    </button>
                                    <button
                                        onClick={() => setModalOpen(false)}
                                        className="p-2 hover:bg-gray-100 dark:hover:bg-white/5 rounded-full transition-colors"
                                    >
                                        <X className="w-6 h-6 text-gray-400" />
                                    </button>
                                </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 bg-gray-100 dark:bg-slate-900/80 p-1 rounded-xl border border-gray-200/60 dark:border-white/10 w-fit">
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('sync')}
                                    className={`px-3.5 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all ${
                                        activeTab === 'sync'
                                            ? 'bg-emerald-600 text-white shadow-sm'
                                            : 'text-gray-500 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                >
                                    Sync & Teach
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('transactions')}
                                    className={`px-3.5 py-1.5 rounded-lg text-xs font-black uppercase tracking-wider transition-all ${
                                        activeTab === 'transactions'
                                            ? 'bg-emerald-600 text-white shadow-sm'
                                            : 'text-gray-500 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                >
                                    All Recent Transactions ({syncResult.allRecentTransactions?.length || 0})
                                </button>
                            </div>
                        </div>

                        {/* Body */}
                        <div className="flex-1 min-h-0 p-7 overflow-y-auto overscroll-contain space-y-6">
                            {activeTab === 'transactions' ? (
                                <div className="space-y-4">
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                        <div>
                                            <h4 className="text-xs font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400">
                                                Recent Checking Activity ({filteredRecentTransactions.length})
                                            </h4>
                                            <p className="text-xs text-gray-400 mt-0.5">
                                                Showing cached transactions from the most recent sync. Click &ldquo;Run Sync Now&rdquo; above to fetch fresh activity from Plaid.
                                            </p>
                                        </div>
                                        <div className="sm:w-64">
                                            <input
                                                type="text"
                                                value={txSearch}
                                                onChange={e => setTxSearch(e.target.value)}
                                                placeholder="Filter by name, date, amount..."
                                                className="w-full bg-gray-50 dark:bg-slate-900 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-xl px-3 py-2 text-xs font-medium focus:ring-2 focus:ring-emerald-500/30 outline-none"
                                            />
                                        </div>
                                    </div>

                                    {filteredRecentTransactions.length > 0 ? (
                                        <div className="space-y-2.5">
                                            {filteredRecentTransactions.map((tx: any) => {
                                                const rawAmt = Number(tx.amount || 0);
                                                const isDeposit = rawAmt < 0;
                                                const absAmt = Math.abs(rawAmt);
                                                const isConsumed =
                                                    (syncResult.consumedTxIds || []).includes(tx.transaction_id) ||
                                                    Boolean(matchedItemMap[tx.transaction_id]);
                                                const matchedName = matchedItemMap[tx.transaction_id];
                                                const isIgnored = ignoredTxSet.has(tx.transaction_id);
                                                return (
                                                    <div
                                                        key={tx.transaction_id}
                                                        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-4 rounded-2xl border ${
                                                            isConsumed
                                                                ? 'bg-emerald-50/60 dark:bg-emerald-500/10 border-emerald-200/60 dark:border-emerald-500/20'
                                                                : 'bg-gray-50/70 dark:bg-white/5 border-gray-200/60 dark:border-white/10'
                                                        }`}
                                                    >
                                                        <div className="min-w-0 flex-1">
                                                            <div className="font-bold text-gray-900 dark:text-white flex flex-wrap items-center gap-2 text-sm">
                                                                {isConsumed && (
                                                                    <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                                                                )}
                                                                <span
                                                                    className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase ${
                                                                        isDeposit
                                                                            ? 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                                                                            : isConsumed
                                                                              ? 'bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300'
                                                                              : 'bg-gray-200/80 dark:bg-white/10 text-gray-600 dark:text-gray-300'
                                                                    }`}
                                                                >
                                                                    {isDeposit ? 'Deposit' : isConsumed ? 'Matched' : 'Outflow'}
                                                                </span>
                                                                <span className="break-words">
                                                                    {matchedName || tx.merchant_name || tx.name}
                                                                </span>
                                                                {isConsumed && (
                                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold uppercase">
                                                                        Paid
                                                                    </span>
                                                                )}
                                                                {isIgnored && !isConsumed && (
                                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-gray-200 dark:bg-white/10 text-gray-500 dark:text-gray-400 font-bold uppercase">
                                                                        Ignored
                                                                    </span>
                                                                )}
                                                                {tx.pending && (
                                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                        Pending
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1 truncate">
                                                                <span className="font-mono">{tx.name}</span> · {tx.date}
                                                            </div>
                                                        </div>
                                                        <div
                                                            className={`font-mono text-sm font-bold text-right whitespace-nowrap ${
                                                                isDeposit
                                                                    ? 'text-emerald-600 dark:text-emerald-400'
                                                                    : 'text-gray-900 dark:text-white'
                                                            }`}
                                                        >
                                                            {isDeposit ? '+' : '-'}${absAmt.toFixed(2)}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <div className="text-sm text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/5 rounded-2xl p-5 text-center">
                                            {syncResult.allRecentTransactions?.length > 0
                                                ? 'No transactions match your search filter.'
                                                : 'No cached transactions saved yet. Click "Run Sync Now" in the top right to load your checking transactions.'}
                                        </div>
                                    )}
                                </div>
                            ) : syncResult.status === 'no_linked_account' ? (
                                <div className="p-5 rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 text-amber-800 dark:text-amber-300 text-sm font-medium">
                                    {syncResult.message}
                                </div>
                            ) : syncResult.error ? (
                                <div className="p-5 rounded-2xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 text-red-700 dark:text-red-300 text-sm font-medium">
                                    {typeof syncResult.error === 'string'
                                        ? syncResult.error
                                        : JSON.stringify(syncResult.error)}
                                </div>
                            ) : (
                                <>
                                    {/* Learning / Unmatched Transactions Section */}
                                    <div>
                                        <div className="flex items-center justify-between mb-3">
                                            <h4 className="text-xs font-black uppercase tracking-widest text-indigo-600 dark:text-indigo-400">
                                                Teach & Match Unmatched Checking Transactions ({activeUnmatchedTransactions.length})
                                            </h4>
                                            <span className="text-xs text-gray-400">
                                                {syncResult.unpaidCreditCards?.length || 0} unpaid cards · {syncResult.unpaidCheckingBills?.length || 0} unpaid checking bills
                                            </span>
                                        </div>

                                        {activeUnmatchedTransactions.length > 0 ? (
                                            <div className="space-y-3">
                                                {totalUnpaidTargets === 0 && (
                                                    <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/20 rounded-xl px-3.5 py-2.5">
                                                        All Credit Cards and Checking Bills are currently marked paid. You can still assign transactions below to teach match keywords for future months.
                                                    </div>
                                                )}
                                                {activeUnmatchedTransactions.map((tx: any) => {
                                                    const selectedTarget = txToTarget[tx.transaction_id] || '';
                                                    const selectableCards =
                                                        syncResult.unpaidCreditCards?.length > 0
                                                            ? syncResult.unpaidCreditCards
                                                            : syncResult.allCreditCards || [];
                                                    const selectableBills =
                                                        syncResult.unpaidCheckingBills?.length > 0
                                                            ? syncResult.unpaidCheckingBills
                                                            : syncResult.allCheckingBills || [];
                                                    return (
                                                        <div
                                                            key={tx.transaction_id}
                                                            className="p-4 rounded-2xl bg-gray-50/70 dark:bg-white/5 border border-gray-200/60 dark:border-white/10 space-y-3"
                                                        >
                                                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                                                <div className="min-w-0 flex-1">
                                                                    <div className="flex items-center gap-2 flex-wrap">
                                                                        <span className="font-bold text-gray-900 dark:text-white text-sm">
                                                                            {tx.name}
                                                                        </span>
                                                                        {tx.pending && (
                                                                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                                Pending
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                    <div className="text-xs text-gray-400 mt-0.5">
                                                                        {tx.date}
                                                                        {tx.merchant_name ? ` · Merchant: ${tx.merchant_name}` : ''}
                                                                    </div>
                                                                </div>
                                                                <div className="flex items-center gap-3 flex-shrink-0">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => toggleIgnoreTransaction(tx.transaction_id, true)}
                                                                        className="px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-white bg-gray-200/70 hover:bg-gray-200 dark:bg-white/10 dark:hover:bg-white/20 transition-colors"
                                                                        title="Move this transaction to the Ignored group at the bottom"
                                                                    >
                                                                        Ignore
                                                                    </button>
                                                                    <div className="font-mono font-bold text-base text-gray-900 dark:text-white">
                                                                        ${Number(tx.amount).toFixed(2)}
                                                                    </div>
                                                                </div>
                                                            </div>

                                                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                                                                <div>
                                                                    <label className="block text-[10px] font-black uppercase tracking-wider text-gray-400 mb-1">
                                                                        {totalUnpaidTargets > 0
                                                                            ? 'Match to Unpaid Credit Card or Checking Bill'
                                                                            : 'Teach Keyword for Credit Card or Checking Bill'}
                                                                    </label>
                                                                    <select
                                                                        value={selectedTarget}
                                                                        onChange={e => handleSelectTargetForTx(tx, e.target.value)}
                                                                        className="w-full bg-white dark:bg-slate-900 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-xl px-3 py-2 text-sm font-medium focus:ring-2 focus:ring-indigo-500/20 outline-none"
                                                                    >
                                                                        <option value="">— Select a Bill or Card —</option>
                                                                        {selectableCards.length > 0 && (
                                                                            <optgroup label={syncResult.unpaidCreditCards?.length > 0 ? '💳 Unpaid Credit Cards' : '💳 Credit Cards (All Paid)'}>
                                                                                {selectableCards.map((c: any) => (
                                                                                    <option key={c.id} value={`card:${c.id}`}>
                                                                                        {c.issuer} - {c.name} — Due: ${Number(c.payment_due || 0).toFixed(2)} (Bal: ${Number(c.current_balance || 0).toFixed(2)})
                                                                                        {c.due_date ? ` · Due ${c.due_date}` : ''}
                                                                                    </option>
                                                                                ))}
                                                                            </optgroup>
                                                                        )}
                                                                        {selectableBills.length > 0 && (
                                                                            <optgroup label={syncResult.unpaidCheckingBills?.length > 0 ? '🧾 Unpaid Checking Bills' : '🧾 Checking Bills (All Paid)'}>
                                                                                {selectableBills.map((b: any) => (
                                                                                    <option key={b.id} value={`bill:${b.id}`}>
                                                                                        {b.name} ({b.category}) — Est. ${Number(b.amount).toFixed(2)}
                                                                                        {b.due_date ? ` · Due ${b.due_date}` : ''}
                                                                                        {b.frequency && b.frequency !== 'Monthly' ? ` [${b.frequency}]` : ''}
                                                                                    </option>
                                                                                ))}
                                                                            </optgroup>
                                                                        )}
                                                                    </select>
                                                                </div>

                                                                {selectedTarget && (() => {
                                                                    const currentMonthPrefix = getCurrentMonthPrefix();
                                                                    const txDateStr = tx.authorized_date || tx.date || toETDateString();
                                                                    const txMonth = txDateStr.slice(0, 7);
                                                                    const [tType, tId] = selectedTarget.split(':');
                                                                    const tObj = tType === 'card'
                                                                        ? (syncResult.allCreditCards || []).find((c: any) => c.id === tId)
                                                                        : (syncResult.allCheckingBills || []).find((b: any) => b.id === tId);
                                                                    const tDueMonth = tObj?.due_date ? String(tObj.due_date).slice(0, 7) : null;
                                                                    const selectedMonth = txBillingMonths[tx.transaction_id] || txMonth;
                                                                    const monthOptions = Array.from(
                                                                        new Set([selectedMonth, txMonth, currentMonthPrefix, tDueMonth].filter(Boolean) as string[])
                                                                    ).sort();
                                                                    const cycleHint =
                                                                        selectedMonth < currentMonthPrefix
                                                                            ? `Logs under ${selectedMonth} & learns keyword (leaves ${currentMonthPrefix} unpaid)`
                                                                            : selectedMonth === currentMonthPrefix
                                                                            ? `Logs under ${selectedMonth}, marks paid & learns keyword`
                                                                            : `Logs under ${selectedMonth} (next cycle) & learns keyword`;

                                                                    return (
                                                                        <>
                                                                            <div>
                                                                                <label className="block text-[10px] font-black uppercase tracking-wider text-indigo-500 mb-1">
                                                                                    Keyword to Remember for Future Months
                                                                                </label>
                                                                                <input
                                                                                    type="text"
                                                                                    value={txKeywords[tx.transaction_id] || ''}
                                                                                    onChange={e =>
                                                                                        setTxKeywords({
                                                                                            ...txKeywords,
                                                                                            [tx.transaction_id]: e.target.value,
                                                                                        })
                                                                                    }
                                                                                    placeholder="e.g. CHASE, ELECTRIC CO, WIRELESS"
                                                                                    className="w-full bg-white dark:bg-slate-900 text-gray-900 dark:text-white border border-indigo-300 dark:border-indigo-500/40 rounded-xl px-3 py-2 text-sm font-mono focus:ring-2 focus:ring-indigo-500/30 outline-none"
                                                                                />
                                                                            </div>
                                                                            <div className="md:col-span-2 flex flex-wrap items-center gap-2.5 pt-1">
                                                                                <label className="text-[10px] font-black uppercase tracking-wider text-gray-500 dark:text-gray-400">
                                                                                    Apply To Cycle:
                                                                                </label>
                                                                                <select
                                                                                    value={selectedMonth}
                                                                                    onChange={e =>
                                                                                        setTxBillingMonths({
                                                                                            ...txBillingMonths,
                                                                                            [tx.transaction_id]: e.target.value,
                                                                                        })
                                                                                    }
                                                                                    className="bg-white dark:bg-slate-900 text-gray-900 dark:text-white border border-gray-200 dark:border-white/10 rounded-lg px-2.5 py-1 text-xs font-mono font-bold focus:ring-2 focus:ring-indigo-500/20 outline-none"
                                                                                >
                                                                                    {monthOptions.map(m => (
                                                                                        <option key={m} value={m}>{m}</option>
                                                                                    ))}
                                                                                </select>
                                                                                <span className={`text-[11px] font-medium ${
                                                                                    selectedMonth < currentMonthPrefix
                                                                                        ? 'text-emerald-600 dark:text-emerald-400'
                                                                                        : 'text-gray-500 dark:text-gray-400'
                                                                                }`}>
                                                                                    {cycleHint}
                                                                                </span>
                                                                            </div>
                                                                        </>
                                                                    );
                                                                })()}
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        ) : (
                                            <div className="text-sm text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/5 rounded-2xl p-4">
                                                {totalUnpaidTargets === 0
                                                    ? 'All Credit Cards and Checking Bills are already marked paid!'
                                                    : 'No unmatched checking outflow transactions to match.'}
                                            </div>
                                        )}
                                    </div>

                                    {/* Auto-Matched Section */}
                                    <div>
                                        <h4 className="text-xs font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400 mb-3">
                                            Auto-Matched & Marked Paid ({syncResult.matched?.length || 0})
                                        </h4>
                                        {syncResult.matched?.length > 0 ? (
                                            <div className="space-y-2.5">
                                                {syncResult.matched.map((m: any) => (
                                                    <div
                                                        key={m.bill_id}
                                                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-4 rounded-2xl bg-emerald-50/60 dark:bg-emerald-500/10 border border-emerald-200/60 dark:border-emerald-500/20"
                                                    >
                                                        <div>
                                                            <div className="font-bold text-gray-900 dark:text-white flex items-center gap-2">
                                                                <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 font-bold uppercase">
                                                                    {m.item_type === 'card' ? 'Credit Card' : 'Bill'}
                                                                </span>
                                                                <span>{m.bill_name}</span>
                                                                {m.item_type !== 'card' && (
                                                                    <span className="text-xs font-normal text-gray-500 dark:text-gray-400">
                                                                        ({m.bill_category})
                                                                    </span>
                                                                )}
                                                                {m.pending && (
                                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                        Pending
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                                                                Matched transaction: <span className="font-mono">{m.transaction_name}</span> ({m.transaction_date})
                                                            </div>
                                                        </div>
                                                        <div className="font-mono text-sm font-bold text-right">
                                                            {m.item_type === 'bill' && m.previous_amount !== m.new_amount ? (
                                                                <div className="flex items-center gap-2">
                                                                    <span className="line-through text-gray-400">
                                                                        ${Number(m.previous_amount).toFixed(2)}
                                                                    </span>
                                                                    <span className="text-emerald-600 dark:text-emerald-400">
                                                                        ${Number(m.new_amount).toFixed(2)}
                                                                    </span>
                                                                </div>
                                                            ) : (
                                                                <span className="text-emerald-600 dark:text-emerald-400">
                                                                    Paid ${Number(m.new_amount).toFixed(2)}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        ) : (
                                            <div className="text-sm text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-white/5 rounded-2xl p-4">
                                                No new automatic matches found on this run.
                                            </div>
                                        )}
                                    </div>

                                    {/* Verified Matches This Month Section */}
                                    {syncResult.existingMatches?.length > 0 && (
                                        <div>
                                            <h4 className="text-xs font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400 mb-3">
                                                Verified Matches This Month ({syncResult.existingMatches.length})
                                            </h4>
                                            <div className="space-y-2.5">
                                                {syncResult.existingMatches.map((m: any) => (
                                                    <div
                                                        key={`${m.bill_id}-${m.transaction_id}`}
                                                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-4 rounded-2xl bg-gray-50/70 dark:bg-white/5 border border-gray-200/60 dark:border-white/10"
                                                    >
                                                        <div>
                                                            <div className="font-bold text-gray-900 dark:text-white flex items-center gap-2">
                                                                <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 font-bold uppercase">
                                                                    {m.item_type === 'card' ? 'Credit Card' : 'Bill'}
                                                                </span>
                                                                <span>{m.bill_name}</span>
                                                                {m.item_type !== 'card' && m.bill_category && (
                                                                    <span className="text-xs font-normal text-gray-500 dark:text-gray-400">
                                                                        ({m.bill_category})
                                                                    </span>
                                                                )}
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold uppercase">
                                                                    Paid
                                                                </span>
                                                                {m.pending && (
                                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                        Pending
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                                                                Matched transaction: <span className="font-mono">{m.transaction_name}</span> ({m.transaction_date})
                                                            </div>
                                                        </div>
                                                        <div className="font-mono text-sm font-bold text-right text-emerald-600 dark:text-emerald-400">
                                                            ${Number(m.amount).toFixed(2)}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    {/* Ignored Transactions Group at Bottom */}
                                    {ignoredUnmatchedTransactions.length > 0 && (
                                        <div>
                                            <h4 className="text-xs font-black uppercase tracking-widest text-gray-500 dark:text-gray-400 mb-3">
                                                Ignored Transactions ({ignoredUnmatchedTransactions.length})
                                            </h4>
                                            <div className="space-y-2">
                                                {ignoredUnmatchedTransactions.map((tx: any) => (
                                                    <div
                                                        key={tx.transaction_id}
                                                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3.5 rounded-2xl bg-gray-100/70 dark:bg-white/[0.03] border border-gray-200/60 dark:border-white/10 opacity-75 hover:opacity-100 transition-opacity"
                                                    >
                                                        <div className="min-w-0 flex-1">
                                                            <div className="flex flex-wrap items-center gap-2">
                                                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-gray-200 dark:bg-white/10 text-gray-500 dark:text-gray-400 font-bold uppercase">
                                                                    Ignored
                                                                </span>
                                                                <span className="font-bold text-gray-700 dark:text-gray-300 text-sm break-words">
                                                                    {tx.name}
                                                                </span>
                                                                {tx.pending && (
                                                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold uppercase">
                                                                        Pending
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="text-xs text-gray-400 mt-0.5">
                                                                {tx.date}
                                                                {tx.merchant_name ? ` · Merchant: ${tx.merchant_name}` : ''}
                                                            </div>
                                                        </div>
                                                        <div className="flex items-center gap-3 flex-shrink-0">
                                                            <button
                                                                type="button"
                                                                onClick={() => toggleIgnoreTransaction(tx.transaction_id, false)}
                                                                className="px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/20 transition-colors"
                                                            >
                                                                Restore
                                                            </button>
                                                            <span className="font-mono font-bold text-sm text-gray-600 dark:text-gray-400">
                                                                ${Number(tx.amount).toFixed(2)}
                                                            </span>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>

                        {/* Footer */}
                        <div className="shrink-0 p-6 border-t border-gray-100 dark:border-white/5 bg-gray-50/30 dark:bg-black/10 flex justify-end gap-3">
                            <button
                                onClick={() => setModalOpen(false)}
                                className="px-6 py-2.5 rounded-xl text-sm font-bold text-gray-500 hover:bg-gray-100 dark:hover:bg-white/5 transition-all"
                            >
                                Close
                            </button>
                            {activeTab === 'sync' && selectedCount > 0 && (
                                <button
                                    onClick={saveLearnedMappings}
                                    disabled={isSaving}
                                    className="px-6 py-2.5 rounded-xl text-sm font-black bg-indigo-600 text-white hover:bg-indigo-500 shadow-lg shadow-indigo-500/30 transition-all disabled:opacity-50 flex items-center gap-2"
                                >
                                    {isSaving ? (
                                        <Loader2 className="w-4 h-4 animate-spin" />
                                    ) : (
                                        <CheckCircle2 className="w-4 h-4" />
                                    )}
                                    Save {selectedCount} Match{selectedCount === 1 ? '' : 'es'} & Mark Paid
                                </button>
                            )}
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </>
    );
};
