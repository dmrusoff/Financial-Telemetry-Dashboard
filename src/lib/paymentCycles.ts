export interface PaymentRecord {
    id?: string;
    item_type: 'card' | 'bill';
    item_id: string;
    billing_month: string; // 'YYYY-MM'
    for_due_date: string | null;
    amount_paid: number;
    paid_date: string | null;
    pending: boolean;
    source: 'bank_tx' | 'bofa_tx' | 'plaid_liability' | 'manual';
    plaid_transaction_id?: string | null;
    plaid_pending_transaction_id?: string | null;
    notes?: string | null;
    created_at?: string;
    updated_at?: string;
}

export type CardDisplayStatus = 'paid_next_cycle' | 'paid' | 'upcoming_next_month' | 'due';

export function isCheckingBillSource(
    source: string | null | undefined,
    bankingAccounts: Array<{ bank?: string | null; name?: string | null }> = []
): boolean {
    const s = String(source || '').trim().toLowerCase();
    if (!s) return false;
    if (s === 'checking' || s.includes('checking')) return true;
    if (s === 'bofa' || s === 'bank of america') return true;
    return bankingAccounts.some(acc => {
        const bank = String(acc?.bank || '').trim().toLowerCase();
        const name = String(acc?.name || '').trim().toLowerCase();
        const combined = [bank, name].filter(Boolean).join(' ');
        return (bank && s === bank) || (name && s === name) || (combined && s === combined);
    });
}

export function toETDateString(date: Date = new Date()): string {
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

export function getCurrentMonthPrefix(todayStr?: string): string {
    return (todayStr || toETDateString(new Date())).slice(0, 7);
}

export function getMonthOffsetPrefix(monthPrefix: string, offsetMonths: number): string {
    const [y, m] = monthPrefix.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + offsetMonths, 1));
    return d.toISOString().slice(0, 7);
}

export function getMonthPrefix(dateStr: string | null | undefined): string | null {
    if (!dateStr) return null;
    const trimmed = String(dateStr).trim();
    if (!trimmed) return null;

    // YYYY-MM-DD or YYYY-MM
    const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?/);
    if (isoMatch) {
        return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}`;
    }

    // MM/DD/YYYY or M/D/YYYY
    const usMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (usMatch) {
        return `${usMatch[3]}-${usMatch[1].padStart(2, '0')}`;
    }

    return null;
}

export function parseDateToISO(dateStr: string | null | undefined): string | null {
    if (!dateStr) return null;
    const trimmed = String(dateStr).trim();
    if (!trimmed) return null;

    const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
        return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
    }

    const usMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (usMatch) {
        return `${usMatch[3]}-${usMatch[1].padStart(2, '0')}-${usMatch[2].padStart(2, '0')}`;
    }

    return null;
}

export function daysBetweenISO(dateStrA: string, dateStrB: string): number {
    const a = new Date(`${dateStrA}T00:00:00Z`).getTime();
    const b = new Date(`${dateStrB}T00:00:00Z`).getTime();
    return Math.round((a - b) / (1000 * 60 * 60 * 24));
}

export function dateToISO(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

export function isMissingRelationOrColumnError(err: any): boolean {
    if (!err) return false;
    const code = String(err.code || '');
    if (code === '42P01' || code === '42703' || code === 'PGRST204' || code === 'PGRST205') {
        return true;
    }
    const msg = String(err.message || err.details || err.hint || '');
    return /does not exist|Could not find the (?:table|column)|schema cache/i.test(msg);
}

export async function fetchPaymentRecordsSafe(
    client: any,
    sinceMonthPrefix?: string
): Promise<{ records: PaymentRecord[]; available: boolean }> {
    try {
        let query = client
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
            console.warn('Error fetching payment_records:', error.message || error);
            return { records: [], available: false };
        }

        const records: PaymentRecord[] = (data || []).map((r: any) => ({
            ...r,
            amount_paid: Number(r.amount_paid ?? 0),
            pending: Boolean(r.pending),
        }));
        return { records, available: true };
    } catch (err) {
        if (!isMissingRelationOrColumnError(err)) {
            console.warn('Unexpected error fetching payment_records:', err);
        }
        return { records: [], available: false };
    }
}

export async function upgradePendingPaymentRecordSafe(
    client: any,
    pendingTxId: string,
    updates: {
        plaid_transaction_id: string;
        amount_paid: number;
        paid_date: string;
        pending: boolean;
    }
): Promise<boolean> {
    if (!pendingTxId) return false;
    try {
        const { data: existing, error: findErr } = await client
            .from('payment_records')
            .select('id, source')
            .eq('plaid_transaction_id', pendingTxId)
            .maybeSingle();

        if (findErr) {
            if (isMissingRelationOrColumnError(findErr)) return false;
            return false;
        }
        if (!existing) return false;

        const { error: updErr } = await client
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

export async function upsertPaymentRecordSafe(
    client: any,
    record: Omit<PaymentRecord, 'id'>
): Promise<boolean> {
    try {
        // 1. If a pending transaction just posted, upgrade the existing pending row in place
        if (record.plaid_pending_transaction_id) {
            const { data: pendingRow, error: pendingFindErr } = await client
                .from('payment_records')
                .select('*')
                .eq('plaid_transaction_id', record.plaid_pending_transaction_id)
                .maybeSingle();

            if (pendingFindErr && isMissingRelationOrColumnError(pendingFindErr)) {
                return false;
            }

            if (pendingRow?.id) {
                const { error: updErr } = await client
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

        // 2. Never clobber an existing checking transaction row when syncing from plaid_liability
        if (record.source === 'plaid_liability') {
            const { data: existingMonthRow, error: existingErr } = await client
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

        const payload = {
            ...record,
            updated_at: new Date().toISOString(),
        };

        const { error } = await client
            .from('payment_records')
            .upsert(payload, { onConflict: 'item_type,item_id,billing_month' });

        if (error) {
            if (isMissingRelationOrColumnError(error)) return false;
            console.warn('Error upserting payment_record:', error.message || error);
            return false;
        }
        return true;
    } catch (err) {
        if (!isMissingRelationOrColumnError(err)) {
            console.warn('Unexpected error upserting payment_record:', err);
        }
        return false;
    }
}

export async function deletePaymentRecordForMonthSafe(
    client: any,
    itemType: 'card' | 'bill',
    itemId: string,
    billingMonth: string
): Promise<boolean> {
    try {
        const { error } = await client
            .from('payment_records')
            .delete()
            .eq('item_type', itemType)
            .eq('item_id', itemId)
            .eq('billing_month', billingMonth);

        if (error) {
            if (isMissingRelationOrColumnError(error)) return false;
            console.warn('Error deleting payment_record:', error.message || error);
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

export function resolvePaymentBillingMonth(
    item: {
        itemType: 'card' | 'bill';
        due_date?: string | null;
        frequency?: string | null;
        last_statement_issue_date?: string | null;
    },
    txDate: string,
    currentMonthPrefix: string
): { billingMonth: string; forDueDate: string | null } {
    if (item.itemType === 'bill') {
        const freq = (item.frequency || 'Monthly').toLowerCase();
        if (freq === 'yearly' || freq === 'biannual') {
            if (item.due_date && Math.abs(daysBetweenISO(txDate, item.due_date)) <= 20) {
                return {
                    billingMonth: item.due_date.slice(0, 7),
                    forDueDate: item.due_date,
                };
            }
            return {
                billingMonth: txDate.slice(0, 7),
                forDueDate: item.due_date || null,
            };
        }

        if (item.due_date) {
            const diff = daysBetweenISO(item.due_date, txDate);
            const sameMonth = item.due_date.slice(0, 7) === txDate.slice(0, 7);
            const dueDay = parseInt(item.due_date.split('-')[2], 10);
            const earlyForFirstFiveDays =
                item.due_date.startsWith(currentMonthPrefix) &&
                dueDay <= 5 &&
                diff >= 0 &&
                diff <= 4;
            if (sameMonth || earlyForFirstFiveDays) {
                return {
                    billingMonth: item.due_date.slice(0, 7),
                    forDueDate: item.due_date,
                };
            }
        }

        return {
            billingMonth: txDate.slice(0, 7),
            forDueDate: null,
        };
    }

    // Credit Card
    if (item.last_statement_issue_date) {
        if (txDate >= item.last_statement_issue_date && item.due_date) {
            return {
                billingMonth: item.due_date.slice(0, 7),
                forDueDate: item.due_date,
            };
        }
        return {
            billingMonth: txDate.slice(0, 7),
            forDueDate: null,
        };
    }

    if (item.due_date) {
        const diff = daysBetweenISO(item.due_date, txDate);
        if (item.due_date.slice(0, 7) === txDate.slice(0, 7) || (diff >= 0 && diff <= 10)) {
            return {
                billingMonth: item.due_date.slice(0, 7),
                forDueDate: item.due_date,
            };
        }
    }

    return {
        billingMonth: txDate.startsWith(currentMonthPrefix) ? currentMonthPrefix : txDate.slice(0, 7),
        forDueDate: null,
    };
}

export function findPaymentRecord(
    records: PaymentRecord[],
    itemType: 'card' | 'bill',
    itemId: string | undefined,
    billingMonth: string
): PaymentRecord | undefined {
    if (!itemId || !billingMonth) return undefined;
    return records.find(
        r => r.item_type === itemType && r.item_id === itemId && r.billing_month === billingMonth
    );
}

export function isCyclePaidForChecklist(
    itemType: 'card' | 'bill',
    item: {
        id?: string;
        paid: boolean;
        dueDateIso?: string | null;
        frequency?: string;
    },
    targetMonth: string,
    records: PaymentRecord[],
    recordsAvailable: boolean
): boolean {
    const rec = findPaymentRecord(records, itemType, item.id, targetMonth);
    if (rec) return true;

    if (itemType === 'card') {
        if (item.dueDateIso && item.dueDateIso.slice(0, 7) === targetMonth && item.paid) {
            return true;
        }
        if (!recordsAvailable) {
            return item.paid;
        }
        return false;
    }

    // Bill
    if (!recordsAvailable || records.length === 0) {
        return item.paid;
    }

    const freq = (item.frequency || 'Monthly').toLowerCase();
    if ((freq === 'yearly' || freq === 'biannual') && item.paid) {
        return true;
    }

    return false;
}

export function isCyclePaidForCashFlow(
    itemType: 'card' | 'bill',
    item: {
        id?: string;
        paid: boolean;
        dueDateIso?: string | null;
    },
    cycleMonth: string,
    records: PaymentRecord[],
    recordsAvailable: boolean,
    bankingBalanceMode: 'available' | 'current' = 'available'
): boolean {
    const rec = findPaymentRecord(records, itemType, item.id, cycleMonth);
    if (rec) {
        if (bankingBalanceMode === 'current' && rec.pending) {
            return false;
        }
        return true;
    }

    if (itemType === 'card' && item.dueDateIso && item.dueDateIso.slice(0, 7) === cycleMonth && item.paid) {
        return true;
    }

    if (!recordsAvailable || (itemType === 'bill' && item.dueDateIso?.slice(0, 7) === cycleMonth && item.paid && records.length === 0)) {
        return item.paid;
    }

    return false;
}

export function getCardDisplayStatus(
    card: {
        id?: string;
        paid: boolean;
        dueDateIso?: string | null;
        paymentDue: number;
    },
    currentMonthPrefix: string,
    records: PaymentRecord[],
    recordsAvailable: boolean
): { status: CardDisplayStatus; currentMonthRecord?: PaymentRecord } {
    const rec = card.id ? findPaymentRecord(records, 'card', card.id, currentMonthPrefix) : undefined;
    const dueMonth = card.dueDateIso ? card.dueDateIso.slice(0, 7) : null;

    if (dueMonth && dueMonth > currentMonthPrefix) {
        if (rec) {
            return { status: 'paid_next_cycle', currentMonthRecord: rec };
        }
        if (!recordsAvailable && card.paid) {
            return { status: 'paid_next_cycle' };
        }
        return { status: 'upcoming_next_month' };
    }

    if (rec || card.paid) {
        return { status: 'paid', currentMonthRecord: rec };
    }

    return { status: 'due' };
}

export function getTrailingCardEstimate(
    cardId: string | undefined,
    records: PaymentRecord[]
): number | null {
    if (!cardId) return null;
    const cardPayments = records
        .filter(r => r.item_type === 'card' && r.item_id === cardId && Number(r.amount_paid) > 0)
        .sort((a, b) => (b.billing_month || '').localeCompare(a.billing_month || ''))
        .slice(0, 3);

    if (cardPayments.length === 0) return null;
    const total = cardPayments.reduce((sum, r) => sum + Number(r.amount_paid), 0);
    return Math.round((total / cardPayments.length) * 100) / 100;
}
