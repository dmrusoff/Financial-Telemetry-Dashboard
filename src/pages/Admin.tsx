import { useState, useEffect, useCallback, useMemo } from 'react';
import { adminSupabase as supabase } from '../lib/supabase';
import { ChevronLeft, Plus, Trash2, Sun, Moon, GripVertical, Loader2, Lock, LogOut, Clock, Settings2, History, X, AlertTriangle } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useFavicon } from '../hooks/useFavicon';
import { useIdleTimeout } from '../hooks/useIdleTimeout';
import {
    PaymentRecord,
    isCheckingBillSource,
    toETDateString,
    getCurrentMonthPrefix,
    getMonthOffsetPrefix,
    fetchPaymentRecordsSafe,
    upsertPaymentRecordSafe,
    deletePaymentRecordForMonthSafe,
    isCyclePaidForChecklist,
    getCardDisplayStatus,
    findPaymentRecord,
} from '../lib/paymentCycles';
import {
    IncomeScheduleConfig,
    INCOME_SCHEDULE_META_KEY,
    PAYCHECK_FREQUENCY_OPTIONS,
    SOCIAL_SECURITY_SCHEDULE_OPTIONS,
    getDefaultIncomeScheduleFromEnv,
    normalizeIncomeScheduleConfig,
    saveIncomeScheduleConfig,
} from '../lib/incomeSchedules';
import {
    PlaidLink,
    SyncPlaidBalances,
    ManagePlaidConnections,
    SyncCheckingBills,
    PlaidSyncConfig,
    CreditCardPaymentMode,
    DEFAULT_PLAID_SYNC_CONFIG,
    savePlaidSyncConfig,
    syncPlaidBalancesCore,
    runScheduledPlaidSync,
} from '../components/PlaidLink';
import {
    DndContext,
    closestCenter,
    KeyboardSensor,
    PointerSensor,
    useSensor,
    useSensors,
    DragEndEvent,
} from '@dnd-kit/core';
import {
    arrayMove,
    SortableContext,
    sortableKeyboardCoordinates,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

interface CreditCard {
    id: string;
    issuer: string;
    name: string;
    current_balance: number;
    credit_limit: number;
    payment_due: number;
    due_date: string | null;
    last_statement_issue_date?: string | null;
    paid: boolean;
    sort_order: number;
    plaid_access_token?: string;
    plaid_item_id?: string;
    plaid_account_id?: string;
    last_plaid_sync?: string;
    plaid_match?: string;
    payment_mode?: CreditCardPaymentMode;
}

interface Bill {
    id: string;
    category: string;
    name: string;
    frequency: string;
    amount: number;
    paid: boolean;
    due_date: string | null;
    source: string;
    sort_order: number;
    plaid_match?: string;
}

interface BankingAccount {
    id: string;
    name: string;
    bank: string;
    account: string | null;
    balance: number;
    sort_order: number;
    plaid_access_token?: string;
    plaid_item_id?: string;
    plaid_account_id?: string;
    last_plaid_sync?: string;
}

interface Investment {
    id: string;
    type: string;
    brokerage: string;
    account: string | null;
    balance: number;
    interest_accrued: number;
    sort_order: number;
    plaid_access_token?: string;
    plaid_item_id?: string;
    plaid_account_id?: string;
    last_plaid_sync?: string;
}

interface Income {
    id: string;
    name: string;
    amount: number;
    sort_order: number;
}

const SOURCE_BADGE_PALETTE = [
    'bg-purple-100 dark:bg-purple-500/20 text-purple-600 dark:text-purple-400',
    'bg-sky-100 dark:bg-sky-500/20 text-sky-600 dark:text-sky-400',
    'bg-amber-100 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400',
    'bg-cyan-100 dark:bg-cyan-500/20 text-cyan-600 dark:text-cyan-400',
    'bg-violet-100 dark:bg-violet-500/20 text-violet-600 dark:text-violet-400',
    'bg-blue-100 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400',
    'bg-orange-100 dark:bg-orange-500/20 text-orange-600 dark:text-orange-400',
    'bg-rose-100 dark:bg-rose-500/20 text-rose-600 dark:text-rose-400',
];

function getDynamicSourceColor(source: string, bankingAccounts: BankingAccount[]): string {
    if (isCheckingBillSource(source, bankingAccounts)) {
        return 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400';
    }
    let hash = 0;
    for (let i = 0; i < source.length; i++) {
        hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
    }
    return SOURCE_BADGE_PALETTE[hash % SOURCE_BADGE_PALETTE.length];
}

// Sortable Row Component
const SortableRow = ({ id, children, onClick, className }: { id: string; children: React.ReactNode; onClick?: () => void; className: string }) => {
    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({ id });

    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
    };

    return (
        <tr ref={setNodeRef} style={style} className={className} onClick={onClick}>
            <td className="px-1 sm:px-2 py-2.5 sm:py-3 w-7 sm:w-10">
                <button type="button" {...attributes} {...listeners} className="cursor-grab active:cursor-grabbing p-1 hover:bg-gray-200 dark:hover:bg-gray-700 rounded" onClick={e => e.stopPropagation()}>
                    <GripVertical className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-gray-400" />
                </button>
            </td>
            {children}
        </tr>
    );
};

const formatPlaidSyncTimestamp = (iso: string) =>
    new Date(iso).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });

const Admin = () => {
    useFavicon('admin');

    const [creditCards, setCreditCards] = useState<CreditCard[]>([]);
    const [bills, setBills] = useState<Bill[]>([]);
    const [bankingAccounts, setBankingAccounts] = useState<BankingAccount[]>([]);
    const [investments, setInvestments] = useState<Investment[]>([]);
    const [income, setIncome] = useState<Income[]>([]);
    const [loading, setLoading] = useState(false);
    const [savingId, setSavingId] = useState<string | null>(null);
    const [plaidSyncConfig, setPlaidSyncConfig] = useState<PlaidSyncConfig>(DEFAULT_PLAID_SYNC_CONFIG);
    const [configSaving, setConfigSaving] = useState(false);
    const [incomeScheduleConfig, setIncomeScheduleConfig] = useState<IncomeScheduleConfig>(() => getDefaultIncomeScheduleFromEnv());
    const [incomeScheduleSaving, setIncomeScheduleSaving] = useState(false);
    const [incomeScheduleSaved, setIncomeScheduleSaved] = useState(false);
    const [paymentRecords, setPaymentRecords] = useState<PaymentRecord[]>([]);
    const [paymentRecordsAvailable, setPaymentRecordsAvailable] = useState(false);
    const [showHistoryModal, setShowHistoryModal] = useState(false);
    const [historyMonthFilter, setHistoryMonthFilter] = useState<string>('all');
    const [historyTypeFilter, setHistoryTypeFilter] = useState<'all' | 'card' | 'bill'>('all');

    const currentMonthPrefix = getCurrentMonthPrefix();
    const currentMonthShort = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short' });

    type EditModalType = 'income' | 'banking' | 'investment' | 'card' | 'bill' | null;
    const [editModalType, setEditModalType] = useState<EditModalType>(null);
    const [editingItem, setEditingItem] = useState<any>(null);

    const [isAuthLoading, setIsAuthLoading] = useState(true);
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [emailInput, setEmailInput] = useState('');
    const [passwordInput, setPasswordInput] = useState('');
    const [loginError, setLoginError] = useState<string | null>(null);

    useEffect(() => {
        const checkSession = async () => {
            const { data: { session } } = await supabase.auth.getSession();
            setIsAuthenticated(!!session);
            setIsAuthLoading(false);
        };

        checkSession();

        const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
            setIsAuthenticated(!!session);
        });

        return () => subscription.unsubscribe();
    }, []);

    // Idle timeout: Auto-logout after 15 minutes of inactivity (OWASP security recommendation)
    const handleIdleLogout = useCallback(async () => {
        console.log('Admin session expired due to inactivity');
        await supabase.auth.signOut();
        setIsAuthenticated(false);
        setLoginError('Session expired due to inactivity. Please log in again.');
    }, []);

    useIdleTimeout({
        timeout: 15 * 60 * 1000,
        onIdle: handleIdleLogout,
        enabled: isAuthenticated,
    });

    const handleLogin = async (e: React.FormEvent) => {
        e.preventDefault();
        setLoginError(null);
        setLoading(true);

        try {
            const { error } = await supabase.auth.signInWithPassword({
                email: emailInput,
                password: passwordInput,
            });

            if (error) {
                setLoginError(error.message);
            } else {
                setIsAuthenticated(true);
                setLoginError(null);
            }
        } catch (err: any) {
            console.error("Login error:", err);
            setLoginError(err.message || "A network error occurred. Check CORS or connection.");
        } finally {
            setLoading(false);
        }
    };

    const handleLogout = async () => {
        await supabase.auth.signOut();
        setIsAuthenticated(false);
    };

    useEffect(() => {
        if (!supabase) {
            console.error("Supabase credentials missing");
            setLoading(false);
            return;
        }
        if (isAuthenticated) {
            fetchData();
        }
    }, [isAuthenticated]);

    const updateLastUpdated = async () => {
        if (!supabase) return;
        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) return;

            await supabase
                .from('dashboard_metadata')
                .upsert({
                    user_id: user.id,
                    key: 'last_updated',
                    value: 'Admin panel update',
                    updated_at: new Date().toISOString()
                }, {
                    onConflict: 'user_id,key'
                });
        } catch (error) {
            console.error('Error updating last_updated timestamp:', error);
        }
    };

    const fetchData = async (silent = false) => {
        if (!supabase) return;
        if (!silent && creditCards.length === 0 && bills.length === 0 && bankingAccounts.length === 0) {
            setLoading(true);
        }
        try {
            const { data: cards } = await supabase
                .from('credit_cards')
                .select('*')
                .order('sort_order', { ascending: true });

            const { data: billsData } = await supabase
                .from('bills')
                .select('*')
                .order('sort_order', { ascending: true });

            const { data: bankingData } = await supabase
                .from('banking')
                .select('*')
                .order('sort_order', { ascending: true });

            const { data: investmentsData } = await supabase
                .from('investments')
                .select('*')
                .order('sort_order', { ascending: true });

            const { data: incomeData } = await supabase
                .from('income')
                .select('*')
                .order('sort_order', { ascending: true });

            const { data: metaRows } = await supabase
                .from('dashboard_metadata')
                .select('key, value, updated_at');

            const twelveMonthsAgoPrefix = getMonthOffsetPrefix(getCurrentMonthPrefix(), -12);
            const paymentRecordsRes = await fetchPaymentRecordsSafe(supabase, twelveMonthsAgoPrefix);
            setPaymentRecords(paymentRecordsRes.records);
            setPaymentRecordsAvailable(paymentRecordsRes.available);

            const mappingMeta = (metaRows || []).find((r: any) => r.key === 'checking_bill_mappings');
            const configMeta = (metaRows || []).find((r: any) => r.key === 'plaid_sync_config');
            const paymentModesMeta = (metaRows || []).find((r: any) => r.key === 'credit_card_payment_modes');
            const incomeScheduleMeta = (metaRows || []).find((r: any) => r.key === INCOME_SCHEDULE_META_KEY);

            let billMappings: Record<string, string> = {};
            if (mappingMeta?.value) {
                try {
                    billMappings = JSON.parse(mappingMeta.value);
                } catch {
                    billMappings = {};
                }
            }

            let paymentModes: Record<string, CreditCardPaymentMode> = {};
            if (paymentModesMeta?.value) {
                try {
                    paymentModes = JSON.parse(paymentModesMeta.value) || {};
                } catch {
                    paymentModes = {};
                }
            }

            let parsedConfig: Partial<PlaidSyncConfig> = {};
            if (configMeta?.value) {
                try {
                    parsedConfig = JSON.parse(configMeta.value);
                } catch {
                    parsedConfig = {};
                }
            }

            const allAccountSyncs = [
                ...(bankingData || []).map((a: any) => a.last_plaid_sync),
                ...(cards || []).map((c: any) => c.last_plaid_sync),
                ...(investmentsData || []).map((i: any) => i.last_plaid_sync),
            ].filter(Boolean) as string[];
            allAccountSyncs.sort((a, b) => b.localeCompare(a));
            const fallbackLastSync = allAccountSyncs[0] || null;

            setPlaidSyncConfig({
                ...DEFAULT_PLAID_SYNC_CONFIG,
                ...parsedConfig,
                lastSyncAt: parsedConfig.lastSyncAt || fallbackLastSync,
            });

            if (cards) {
                setCreditCards(
                    cards.map((c: any) => ({
                        ...c,
                        plaid_match: billMappings[c.id] || c.plaid_match || '',
                        payment_mode: paymentModes[c.id] || 'statement',
                    }))
                );
            }
            if (billsData) {
                setBills(
                    billsData.map((b: any) => ({
                        ...b,
                        plaid_match: billMappings[b.id] || b.plaid_match || '',
                    }))
                );
            }
            if (bankingData) setBankingAccounts(bankingData);
            if (investmentsData) setInvestments(investmentsData);
            if (incomeData) setIncome(incomeData);

            const envIncomeDefaults = getDefaultIncomeScheduleFromEnv();
            if (incomeScheduleMeta?.value) {
                try {
                    const parsedIncomeSchedule = JSON.parse(incomeScheduleMeta.value);
                    setIncomeScheduleConfig(normalizeIncomeScheduleConfig(parsedIncomeSchedule, envIncomeDefaults));
                } catch {
                    setIncomeScheduleConfig(envIncomeDefaults);
                }
            } else {
                const hasLegacySSRow = Boolean(
                    (incomeData || []).some((i: any) => String(i.name || '').toLowerCase().includes('social security') && Number(i.amount) > 0)
                );
                if (!import.meta.env.VITE_SOCIAL_SECURITY_SCHEDULE && hasLegacySSRow) {
                    setIncomeScheduleConfig({ ...envIncomeDefaults, socialSecuritySchedule: 'fourth_wednesday' });
                } else {
                    setIncomeScheduleConfig(envIncomeDefaults);
                }
            }
        } catch (error) {
            console.error('Error fetching data:', error);
        } finally {
            setLoading(false);
        }
    };

    const handleUpdatePlaidConfig = async (
        partial: Partial<PlaidSyncConfig>,
        resyncBankingBalances = false
    ) => {
        const nextConfig: PlaidSyncConfig = {
            ...plaidSyncConfig,
            ...partial,
        };
        setPlaidSyncConfig(nextConfig);
        setConfigSaving(true);
        try {
            const { data: { user } } = await supabase.auth.getUser();
            await savePlaidSyncConfig(nextConfig, user?.id);
            if (resyncBankingBalances && partial.bankingBalanceMode) {
                const syncedAt = await syncPlaidBalancesCore(partial.bankingBalanceMode);
                setPlaidSyncConfig(prev => ({ ...prev, lastSyncAt: syncedAt }));
                await fetchData(true);
            }
        } catch (error) {
            console.error('Error updating Plaid sync config:', error);
        } finally {
            setConfigSaving(false);
        }
    };

    const handleUpdateIncomeSchedule = async (partial: Partial<IncomeScheduleConfig>) => {
        const nextConfig = normalizeIncomeScheduleConfig({
            ...incomeScheduleConfig,
            ...partial,
        });
        setIncomeScheduleConfig(nextConfig);
        setIncomeScheduleSaving(true);
        setIncomeScheduleSaved(false);
        try {
            const { data: { user } } = await supabase.auth.getUser();
            await saveIncomeScheduleConfig(supabase, nextConfig, user?.id);
            setIncomeScheduleSaved(true);
            setTimeout(() => setIncomeScheduleSaved(false), 2000);
        } catch (error) {
            console.error('Error updating income schedule config:', error);
        } finally {
            setIncomeScheduleSaving(false);
        }
    };

    // Scheduled daily auto-sync check (evaluates against Eastern Time)
    useEffect(() => {
        if (!isAuthenticated) return;
        const checkScheduledSync = async () => {
            if (!plaidSyncConfig.autoSyncBills && !plaidSyncConfig.autoSyncBalances) return;

            const now = new Date();
            const etParts = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/New_York',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
            }).formatToParts(now);

            const y = etParts.find(p => p.type === 'year')?.value;
            const m = etParts.find(p => p.type === 'month')?.value;
            const d = etParts.find(p => p.type === 'day')?.value;
            const hr = etParts.find(p => p.type === 'hour')?.value || '00';
            const min = etParts.find(p => p.type === 'minute')?.value || '00';

            const todayET = `${y}-${m}-${d}`;
            const currentHHMM = `${hr === '24' ? '00' : hr}:${min}`;
            const targetHHMM = plaidSyncConfig.syncTime || '07:00';

            if (plaidSyncConfig.lastAutoRunDate !== todayET && currentHHMM >= targetHHMM) {
                setConfigSaving(true);
                try {
                    const { syncedAt } = await runScheduledPlaidSync({
                        ...plaidSyncConfig,
                        lastAutoRunDate: todayET,
                    });
                    setPlaidSyncConfig(prev => ({
                        ...prev,
                        lastSyncAt: syncedAt,
                        lastAutoRunDate: todayET,
                    }));
                    await fetchData(true);
                } catch (err) {
                    console.error('Scheduled auto-sync error:', err);
                } finally {
                    setConfigSaving(false);
                }
            }
        };

        checkScheduledSync();
        const timer = setInterval(checkScheduledSync, 60 * 1000);
        return () => clearInterval(timer);
    }, [isAuthenticated, plaidSyncConfig]);

    const refreshPaymentRecords = async () => {
        const twelveMonthsAgoPrefix = getMonthOffsetPrefix(getCurrentMonthPrefix(), -12);
        const res = await fetchPaymentRecordsSafe(supabase, twelveMonthsAgoPrefix);
        setPaymentRecords(res.records);
        setPaymentRecordsAvailable(res.available);
    };

    const historyMonths = useMemo(() => {
        const set = new Set<string>();
        set.add(currentMonthPrefix);
        paymentRecords.forEach(r => {
            if (r.billing_month) set.add(r.billing_month);
        });
        return Array.from(set).sort((a, b) => b.localeCompare(a));
    }, [paymentRecords, currentMonthPrefix]);

    const filteredHistoryRecords = useMemo(() => {
        return paymentRecords.filter(r => {
            if (historyMonthFilter !== 'all' && r.billing_month !== historyMonthFilter) return false;
            if (historyTypeFilter !== 'all' && r.item_type !== historyTypeFilter) return false;
            return true;
        });
    }, [paymentRecords, historyMonthFilter, historyTypeFilter]);

    const billSourceOptions = useMemo(() => {
        const options = new Set<string>(['Checking']);
        bankingAccounts.forEach(acc => {
            if (acc.bank && acc.bank.trim()) options.add(acc.bank.trim());
        });
        creditCards.forEach(card => {
            if (card.name && card.name.trim()) options.add(card.name.trim());
        });
        if (editModalType === 'bill' && editingItem?.source && String(editingItem.source).trim()) {
            options.add(String(editingItem.source).trim());
        }
        return Array.from(options);
    }, [bankingAccounts, creditCards, editModalType, editingItem?.source]);

    const resolveHistoryItemLabel = (rec: PaymentRecord) => {
        if (rec.item_type === 'card') {
            const card = creditCards.find(c => c.id === rec.item_id);
            return card ? `${card.issuer} - ${card.name}` : 'Deleted Card';
        }
        const bill = bills.find(b => b.id === rec.item_id);
        return bill ? `${bill.category} - ${bill.name}` : 'Deleted Bill';
    };

    const deleteHistoryRecord = async (rec: PaymentRecord) => {
        if (!rec.id || !confirm('Remove this payment record?')) return;
        const { error } = await supabase.from('payment_records').delete().eq('id', rec.id);
        if (!error) {
            setPaymentRecords(prev => prev.filter(r => r.id !== rec.id));
            if (rec.item_type === 'card') {
                const card = creditCards.find(c => c.id === rec.item_id);
                const cardDueMonth = card?.due_date ? card.due_date.slice(0, 7) : null;
                if (card && (!cardDueMonth || cardDueMonth === rec.billing_month)) {
                    await supabase.from('credit_cards').update({ paid: false }).eq('id', card.id);
                    setCreditCards(prev => prev.map(c => c.id === card.id ? { ...c, paid: false } : c));
                }
            } else {
                const bill = bills.find(b => b.id === rec.item_id);
                if (bill && getBillTargetMonth(bill) === rec.billing_month) {
                    await supabase.from('bills').update({ paid: false }).eq('id', bill.id);
                    setBills(prev => prev.map(b => b.id === bill.id ? { ...b, paid: false } : b));
                }
            }
            await updateLastUpdated();
        }
    };

    const getCardEffectivePaid = (card: CreditCard) => {
        const { status, currentMonthRecord } = getCardDisplayStatus(
            {
                id: card.id,
                paid: card.paid,
                dueDateIso: card.due_date,
                paymentDue: card.payment_due,
            },
            currentMonthPrefix,
            paymentRecords,
            paymentRecordsAvailable
        );
        return {
            isPaidThisMonth: status === 'paid' || status === 'paid_next_cycle',
            status,
            currentMonthRecord,
        };
    };

    const getBillTargetMonth = (bill: Bill) => {
        const freq = (bill.frequency || 'Monthly').toLowerCase();
        if ((freq === 'yearly' || freq === 'biannual') && bill.due_date) {
            return bill.due_date.slice(0, 7);
        }
        return currentMonthPrefix;
    };

    const getBillEffectivePaid = (bill: Bill) => {
        const targetMonth = getBillTargetMonth(bill);
        const isPaid = isCyclePaidForChecklist(
            'bill',
            { id: bill.id, paid: bill.paid, dueDateIso: bill.due_date, frequency: bill.frequency },
            targetMonth,
            paymentRecords,
            paymentRecordsAvailable
        );
        const record = findPaymentRecord(paymentRecords, 'bill', bill.id, targetMonth);
        return { isPaid, targetMonth, record };
    };

    const syncCardDates = async () => {
        if (!supabase) return;
        if (!confirm("This will update Credit Card due dates to the current month (Plaid cards whose due date already rolled to a future month are preserved). Continue?")) return;

        setLoading(true);
        const today = new Date();
        const currentYear = today.getFullYear();
        const currentMonth = today.getMonth() + 1;
        const maxDaysInMonth = new Date(currentYear, currentMonth, 0).getDate();

        try {
            const updatedCards = creditCards.map(card => {
                if (!card.due_date) return card;
                if (card.plaid_access_token && card.due_date.slice(0, 7) > currentMonthPrefix) {
                    return card;
                }
                const originalDay = parseInt(card.due_date.split('-')[2], 10);
                const clampedDay = Math.min(originalDay, maxDaysInMonth);
                const newDate = `${currentYear}-${String(currentMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
                return { ...card, due_date: newDate };
            });

            const cardUpdates = updatedCards.map(c => supabase.from('credit_cards').update({ due_date: c.due_date }).eq('id', c.id));
            await Promise.all(cardUpdates);
            setCreditCards(updatedCards);
            await updateLastUpdated();
        } catch (error) {
            console.error("Error syncing card dates", error);
        } finally {
            setLoading(false);
        }
    };

    const syncBillDates = async () => {
        if (!supabase) return;
        if (!confirm("This will update all Monthly bill due dates to the current month. Continue?")) return;

        setLoading(true);
        const today = new Date();
        const currentYear = today.getFullYear();
        const currentMonth = today.getMonth() + 1;
        const maxDaysInMonth = new Date(currentYear, currentMonth, 0).getDate();

        try {
            const updatedBills = bills.map(bill => {
                if (!bill.due_date || bill.frequency !== 'Monthly') return bill;
                const originalDay = parseInt(bill.due_date.split('-')[2], 10);
                const clampedDay = Math.min(originalDay, maxDaysInMonth);
                const newDate = `${currentYear}-${String(currentMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
                return { ...bill, due_date: newDate };
            });

            const billUpdates = updatedBills.map(b => supabase.from('bills').update({ due_date: b.due_date }).eq('id', b.id));
            await Promise.all(billUpdates);
            setBills(updatedBills);
            await updateLastUpdated();
        } catch (error) {
            console.error("Error syncing bill dates", error);
        } finally {
            setLoading(false);
        }
    };

    const uncheckAllCards = async () => {
        if (!supabase) return;
        if (!confirm(`This will mark all Credit Cards as UNPAID for ${currentMonthShort}. Continue?`)) return;

        setLoading(true);
        try {
            const { error } = await supabase
                .from('credit_cards')
                .update({ paid: false })
                .is('paid', true);

            if (error) throw error;
            if (paymentRecordsAvailable) {
                await supabase
                    .from('payment_records')
                    .delete()
                    .eq('item_type', 'card')
                    .eq('billing_month', currentMonthPrefix);
                setPaymentRecords(prev =>
                    prev.filter(r => !(r.item_type === 'card' && r.billing_month === currentMonthPrefix))
                );
            }
            setCreditCards(prev => prev.map(c => ({ ...c, paid: false })));
            await updateLastUpdated();
        } catch (error) {
            console.error("Error unchecking cards", error);
        } finally {
            setLoading(false);
        }
    };

    const uncheckAllBills = async () => {
        if (!supabase) return;
        if (!confirm(`This will mark all Bills as UNPAID for ${currentMonthShort}. Continue?`)) return;

        setLoading(true);
        try {
            const { error } = await supabase
                .from('bills')
                .update({ paid: false })
                .is('paid', true);

            if (error) throw error;
            if (paymentRecordsAvailable) {
                await supabase
                    .from('payment_records')
                    .delete()
                    .eq('item_type', 'bill')
                    .eq('billing_month', currentMonthPrefix);
                setPaymentRecords(prev =>
                    prev.filter(r => !(r.item_type === 'bill' && r.billing_month === currentMonthPrefix))
                );
            }
            setBills(prev => prev.map(b => ({ ...b, paid: false })));
            await updateLastUpdated();
        } catch (error) {
            console.error("Error unchecking bills", error);
        } finally {
            setLoading(false);
        }
    };

    const addNewCard = async () => {
        if (!supabase) return;
        const newCard = {
            issuer: 'New Bank',
            name: 'New Card',
            current_balance: 0,
            credit_limit: 0,
            payment_due: 0,
            paid: false,
            sort_order: creditCards.length + 1
        };
        const { data } = await supabase.from('credit_cards').insert(newCard).select().single();
        if (data) {
            setCreditCards([...creditCards, data]);
            await updateLastUpdated();
        }
    };

    const addNewBill = async () => {
        if (!supabase) return;
        const newBill = {
            category: 'New Category',
            name: 'New Bill',
            frequency: 'Monthly',
            amount: 0,
            paid: false,
            sort_order: bills.length + 1
        };
        const { data } = await supabase.from('bills').insert(newBill).select().single();
        if (data) {
            setBills([...bills, data]);
            await updateLastUpdated();
        }
    };

    const addNewIncome = async () => {
        if (!supabase) return;
        const newIncome = {
            name: 'New Income Source',
            amount: 0,
            sort_order: income.length + 1
        };
        const { data } = await supabase.from('income').insert(newIncome).select().single();
        if (data) {
            setIncome([...income, data]);
            await updateLastUpdated();
        }
    };

    const deleteItem = async (table: 'credit_cards' | 'bills' | 'banking' | 'investments' | 'income', id: string) => {
        if (!supabase) return;
        if (!confirm('Are you sure you want to delete this item?')) return;

        await supabase.from(table).delete().eq('id', id);
        if (table === 'credit_cards') {
            setCreditCards(prev => prev.filter(c => c.id !== id));
        } else if (table === 'bills') {
            setBills(prev => prev.filter(b => b.id !== id));
        } else if (table === 'banking') {
            setBankingAccounts(prev => prev.filter(b => b.id !== id));
        } else if (table === 'investments') {
            setInvestments(prev => prev.filter(i => i.id !== id));
        } else if (table === 'income') {
            setIncome(prev => prev.filter(i => i.id !== id));
        }
        await updateLastUpdated();
    };

    const addNewBankingAccount = async () => {
        if (!supabase) return;
        const newAccount = {
            name: 'New Account',
            bank: 'New Bank',
            account: '',
            balance: 0,
            sort_order: bankingAccounts.length + 1
        };
        const { data } = await supabase.from('banking').insert(newAccount).select().single();
        if (data) {
            setBankingAccounts([...bankingAccounts, data]);
            await updateLastUpdated();
        }
    };

    const addNewInvestment = async () => {
        if (!supabase) return;
        const newInvestment = {
            type: 'New Type',
            brokerage: 'New Brokerage',
            account: '',
            balance: 0,
            interest_accrued: 0,
            sort_order: investments.length + 1
        };
        const { data } = await supabase.from('investments').insert(newInvestment).select().single();
        if (data) {
            setInvestments([...investments, data]);
            await updateLastUpdated();
        }
    };

    const [darkMode, setDarkMode] = useState(true);

    useEffect(() => {
        if (darkMode) {
            document.documentElement.classList.add('dark');
        } else {
            document.documentElement.classList.remove('dark');
        }
    }, [darkMode]);

    const cleanNumericInput = (raw: string) => {
        if (raw === '') return '';
        return raw.replace(/^(-?)0+(?=\d)/, '$1');
    };

    const formatFieldToTwoDecimals = (field: string, rawVal: string, inputEl?: HTMLInputElement) => {
        const parsed = parseFloat(rawVal);
        const formatted = isNaN(parsed) ? '0.00' : parsed.toFixed(2);
        if (inputEl) {
            inputEl.value = formatted;
        }
        setEditingItem((prev: any) => (prev ? { ...prev, [field]: formatted } : prev));
    };

    const openEditModal = (type: EditModalType, item: any) => {
        setEditModalType(type);
        const cloned: any = {
            ...item,
            sort_order: item.sort_order != null ? String(item.sort_order) : '0',
        };
        if (type === 'income' || type === 'bill') {
            cloned.amount = Number(item.amount ?? 0).toFixed(2);
            if (type === 'bill') {
                cloned.paid = getBillEffectivePaid(item).isPaid;
            }
        } else if (type === 'banking') {
            cloned.balance = Number(item.balance ?? 0).toFixed(2);
        } else if (type === 'investment') {
            cloned.balance = Number(item.balance ?? 0).toFixed(2);
            cloned.interest_accrued = Number(item.interest_accrued ?? 0).toFixed(2);
        } else if (type === 'card') {
            cloned.credit_limit = Number(item.credit_limit ?? 0).toFixed(2);
            cloned.current_balance = Number(item.current_balance ?? 0).toFixed(2);
            cloned.payment_due = Number(item.payment_due ?? 0).toFixed(2);
            cloned.payment_mode = item.payment_mode || 'statement';
            cloned.paid = getCardEffectivePaid(item).isPaidThisMonth;
        }
        setEditingItem(cloned);
    };

    const closeEditModal = () => {
        setEditModalType(null);
        setEditingItem(null);
    };

    const saveEditModal = async () => {
        if (!editingItem || !editModalType || !supabase) return;
        setSavingId(editingItem.id);

        try {
            if (editModalType === 'income') {
                const updates = {
                    name: editingItem.name,
                    amount: parseFloat(editingItem.amount) || 0,
                    sort_order: parseInt(editingItem.sort_order, 10) || 0
                };
                await supabase.from('income').update(updates).eq('id', editingItem.id);
                setIncome(prev => prev.map(i => i.id === editingItem.id ? { ...i, ...updates } : i));
            } else if (editModalType === 'banking') {
                const updates = {
                    name: editingItem.name,
                    bank: editingItem.bank,
                    account: editingItem.account,
                    balance: parseFloat(editingItem.balance) || 0,
                    sort_order: parseInt(editingItem.sort_order, 10) || 0,
                    plaid_access_token: editingItem.plaid_access_token,
                    plaid_item_id: editingItem.plaid_item_id,
                    plaid_account_id: editingItem.plaid_account_id,
                    last_plaid_sync: editingItem.last_plaid_sync
                };
                await supabase.from('banking').update(updates).eq('id', editingItem.id);
                setBankingAccounts(prev => prev.map(a => a.id === editingItem.id ? { ...a, ...updates } : a));
            } else if (editModalType === 'investment') {
                const updates = {
                    type: editingItem.type,
                    brokerage: editingItem.brokerage,
                    account: editingItem.account,
                    balance: parseFloat(editingItem.balance) || 0,
                    interest_accrued: parseFloat(editingItem.interest_accrued) || 0,
                    sort_order: parseInt(editingItem.sort_order, 10) || 0,
                    plaid_access_token: editingItem.plaid_access_token,
                    plaid_item_id: editingItem.plaid_item_id,
                    plaid_account_id: editingItem.plaid_account_id,
                    last_plaid_sync: editingItem.last_plaid_sync
                };
                await supabase.from('investments').update(updates).eq('id', editingItem.id);
                setInvestments(prev => prev.map(inv => inv.id === editingItem.id ? { ...inv, ...updates } : inv));
            } else if (editModalType === 'card') {
                const dueMonth = editingItem.due_date ? String(editingItem.due_date).slice(0, 7) : null;
                const isNextCycleDue = Boolean(dueMonth && dueMonth > currentMonthPrefix);
                const nextPaidForRow = isNextCycleDue ? false : Boolean(editingItem.paid);
                const updates = {
                    issuer: editingItem.issuer,
                    name: editingItem.name,
                    credit_limit: parseFloat(editingItem.credit_limit) || 0,
                    current_balance: parseFloat(editingItem.current_balance) || 0,
                    payment_due: parseFloat(editingItem.payment_due) || 0,
                    due_date: editingItem.due_date,
                    paid: nextPaidForRow,
                    sort_order: parseInt(editingItem.sort_order, 10) || 0,
                    plaid_access_token: editingItem.plaid_access_token,
                    plaid_item_id: editingItem.plaid_item_id,
                    plaid_account_id: editingItem.plaid_account_id,
                    last_plaid_sync: editingItem.last_plaid_sync
                };
                await supabase.from('credit_cards').update(updates).eq('id', editingItem.id);

                if (paymentRecordsAvailable) {
                    if (editingItem.paid) {
                        const existingRec = findPaymentRecord(paymentRecords, 'card', editingItem.id, currentMonthPrefix);
                        if (!existingRec) {
                            await upsertPaymentRecordSafe(supabase, {
                                item_type: 'card',
                                item_id: editingItem.id,
                                billing_month: currentMonthPrefix,
                                for_due_date: dueMonth === currentMonthPrefix ? editingItem.due_date : null,
                                amount_paid: updates.payment_due || updates.current_balance || 0,
                                paid_date: toETDateString(),
                                pending: false,
                                source: 'manual',
                            });
                        }
                    } else {
                        await deletePaymentRecordForMonthSafe(supabase, 'card', editingItem.id, currentMonthPrefix);
                    }
                    await refreshPaymentRecords();
                }

                const cleanMatch = (editingItem.plaid_match || '').trim();
                const nextPaymentMode: CreditCardPaymentMode = editingItem.payment_mode || 'statement';
                try {
                    const { data: { user } } = await supabase.auth.getUser();
                    if (user) {
                        const { data: metaRows } = await supabase
                            .from('dashboard_metadata')
                            .select('key, value')
                            .eq('user_id', user.id)
                            .in('key', ['checking_bill_mappings', 'credit_card_payment_modes']);

                        const existingMeta = (metaRows || []).find((r: any) => r.key === 'checking_bill_mappings');
                        let currentMap: Record<string, string> = {};
                        if (existingMeta?.value) {
                            try {
                                currentMap = JSON.parse(existingMeta.value);
                            } catch {
                                currentMap = {};
                            }
                        }
                        if (cleanMatch) {
                            currentMap[editingItem.id] = cleanMatch;
                        } else {
                            delete currentMap[editingItem.id];
                        }

                        const existingModesMeta = (metaRows || []).find((r: any) => r.key === 'credit_card_payment_modes');
                        let currentModesMap: Record<string, CreditCardPaymentMode> = {};
                        if (existingModesMeta?.value) {
                            try {
                                currentModesMap = JSON.parse(existingModesMeta.value) || {};
                            } catch {
                                currentModesMap = {};
                            }
                        }
                        if (nextPaymentMode !== 'statement') {
                            currentModesMap[editingItem.id] = nextPaymentMode;
                        } else {
                            delete currentModesMap[editingItem.id];
                        }

                        const nowIso = new Date().toISOString();
                        await supabase.from('dashboard_metadata').upsert(
                            [
                                {
                                    user_id: user.id,
                                    key: 'checking_bill_mappings',
                                    value: JSON.stringify(currentMap),
                                    updated_at: nowIso,
                                },
                                {
                                    user_id: user.id,
                                    key: 'credit_card_payment_modes',
                                    value: JSON.stringify(currentModesMap),
                                    updated_at: nowIso,
                                },
                            ],
                            { onConflict: 'user_id,key' }
                        );
                    }
                    await supabase.from('credit_cards').update({ plaid_match: cleanMatch || null }).eq('id', editingItem.id);
                } catch {
                    // Ignore if plaid_match column is not yet added
                }

                setCreditCards(prev =>
                    prev.map(c =>
                        c.id === editingItem.id
                            ? { ...c, ...updates, plaid_match: cleanMatch, payment_mode: nextPaymentMode }
                            : c
                    )
                );
            } else if (editModalType === 'bill') {
                const updates = {
                    category: editingItem.category,
                    name: editingItem.name,
                    frequency: editingItem.frequency,
                    amount: parseFloat(editingItem.amount) || 0,
                    due_date: editingItem.due_date,
                    paid: editingItem.paid,
                    source: editingItem.source,
                    sort_order: parseInt(editingItem.sort_order, 10) || 0
                };
                await supabase.from('bills').update(updates).eq('id', editingItem.id);

                if (paymentRecordsAvailable) {
                    const targetMonth = getBillTargetMonth({ ...editingItem, ...updates } as Bill);
                    if (editingItem.paid) {
                        const existingRec = findPaymentRecord(paymentRecords, 'bill', editingItem.id, targetMonth);
                        if (!existingRec) {
                            await upsertPaymentRecordSafe(supabase, {
                                item_type: 'bill',
                                item_id: editingItem.id,
                                billing_month: targetMonth,
                                for_due_date: updates.due_date || null,
                                amount_paid: updates.amount || 0,
                                paid_date: toETDateString(),
                                pending: false,
                                source: 'manual',
                            });
                        }
                    } else {
                        await deletePaymentRecordForMonthSafe(supabase, 'bill', editingItem.id, targetMonth);
                    }
                    await refreshPaymentRecords();
                }

                const cleanMatch = (editingItem.plaid_match || '').trim();
                try {
                    const { data: { user } } = await supabase.auth.getUser();
                    if (user) {
                        const { data: existingMeta } = await supabase
                            .from('dashboard_metadata')
                            .select('value')
                            .eq('user_id', user.id)
                            .eq('key', 'checking_bill_mappings')
                            .maybeSingle();

                        let currentMap: Record<string, string> = {};
                        if (existingMeta?.value) {
                            try {
                                currentMap = JSON.parse(existingMeta.value);
                            } catch {
                                currentMap = {};
                            }
                        }
                        if (cleanMatch) {
                            currentMap[editingItem.id] = cleanMatch;
                        } else {
                            delete currentMap[editingItem.id];
                        }
                        await supabase.from('dashboard_metadata').upsert(
                            {
                                user_id: user.id,
                                key: 'checking_bill_mappings',
                                value: JSON.stringify(currentMap),
                                updated_at: new Date().toISOString(),
                            },
                            { onConflict: 'user_id,key' }
                        );
                    }
                    await supabase.from('bills').update({ plaid_match: cleanMatch || null }).eq('id', editingItem.id);
                } catch {
                    // Ignore if plaid_match column is not yet added
                }

                setBills(prev => prev.map(b => b.id === editingItem.id ? { ...b, ...updates, plaid_match: cleanMatch } : b));
            }
            await updateLastUpdated();
        } catch (error) {
            console.error('Error saving changes:', error);
        } finally {
            setSavingId(null);
            closeEditModal();
        }
    };

    const togglePaid = async (type: 'card' | 'bill', id: string, currentPaid: boolean) => {
        if (!supabase) return;
        setSavingId(id);

        const newPaid = !currentPaid;

        try {
            if (type === 'card') {
                const card = creditCards.find(c => c.id === id);
                const cardDueMonth = card?.due_date ? card.due_date.slice(0, 7) : null;
                const shouldUpdateCardRow = !cardDueMonth || cardDueMonth <= currentMonthPrefix;

                if (paymentRecordsAvailable) {
                    if (newPaid) {
                        await upsertPaymentRecordSafe(supabase, {
                            item_type: 'card',
                            item_id: id,
                            billing_month: currentMonthPrefix,
                            for_due_date: cardDueMonth === currentMonthPrefix ? (card?.due_date || null) : null,
                            amount_paid: Number(card?.payment_due) || Number(card?.current_balance) || 0,
                            paid_date: toETDateString(),
                            pending: false,
                            source: 'manual',
                        });
                    } else {
                        await deletePaymentRecordForMonthSafe(supabase, 'card', id, currentMonthPrefix);
                    }
                    await refreshPaymentRecords();
                }

                if (shouldUpdateCardRow || !paymentRecordsAvailable) {
                    await supabase.from('credit_cards').update({ paid: newPaid }).eq('id', id);
                    setCreditCards(prev => prev.map(c => c.id === id ? { ...c, paid: newPaid } : c));
                }
            } else {
                const bill = bills.find(b => b.id === id);
                const targetMonth = bill ? getBillTargetMonth(bill) : currentMonthPrefix;

                if (paymentRecordsAvailable) {
                    if (newPaid) {
                        await upsertPaymentRecordSafe(supabase, {
                            item_type: 'bill',
                            item_id: id,
                            billing_month: targetMonth,
                            for_due_date: bill?.due_date || null,
                            amount_paid: Number(bill?.amount) || 0,
                            paid_date: toETDateString(),
                            pending: false,
                            source: 'manual',
                        });
                    } else {
                        await deletePaymentRecordForMonthSafe(supabase, 'bill', id, targetMonth);
                    }
                    await refreshPaymentRecords();
                }

                await supabase.from('bills').update({ paid: newPaid }).eq('id', id);
                setBills(prev => prev.map(b => b.id === id ? { ...b, paid: newPaid } : b));
            }
            await updateLastUpdated();
        } catch (error) {
            console.error('Error toggling paid status:', error);
        } finally {
            setSavingId(null);
        }
    };

    const formatDate = (dateStr: string | null) => {
        if (!dateStr) return '—';
        const [year, month, day] = dateStr.split('-');
        return `${month}/${day}/${year}`;
    };

    const formatShortDate = (dateStr: string | null) => {
        if (!dateStr) return '—';
        const [, month, day] = dateStr.split('-');
        return `${month}/${day}`;
    };

    const sensors = useSensors(
        useSensor(PointerSensor, {
            activationConstraint: {
                distance: 8,
            },
        }),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    const handleDragEnd = async (
        event: DragEndEvent,
        items: any[],
        setItems: React.Dispatch<React.SetStateAction<any[]>>,
        tableName: string
    ) => {
        const { active, over } = event;
        if (!over || active.id === over.id || !supabase) return;

        const oldIndex = items.findIndex(item => item.id === active.id);
        const newIndex = items.findIndex(item => item.id === over.id);

        const reorderedItems = arrayMove(items, oldIndex, newIndex);

        const updatedItems = reorderedItems.map((item, index) => ({
            ...item,
            sort_order: index + 1
        }));

        setItems(updatedItems);

        try {
            for (const item of updatedItems) {
                await supabase.from(tableName).update({ sort_order: item.sort_order }).eq('id', item.id);
            }
            await updateLastUpdated();
        } catch (error) {
            console.error('Error updating sort order:', error);
        }
    };

    const getModalTitle = () => {
        if (!editModalType) return '';
        return {
            income: 'Edit Income',
            banking: 'Edit Banking Account',
            investment: 'Edit Investment',
            card: 'Edit Credit Card',
            bill: 'Edit Bill'
        }[editModalType];
    };

    if (isAuthLoading) {
        return (
            <div className="min-h-screen flex items-center justify-center p-4 transition-colors relative overflow-hidden bg-slate-50 dark:bg-slate-900">
                <div className="absolute top-[-20%] left-[-10%] w-[50%] h-[50%] rounded-full bg-indigo-500/20 dark:bg-indigo-600/20 blur-[120px] animate-pulse pointer-events-none duration-1000" />
                <div className="absolute bottom-[-20%] right-[-10%] w-[50%] h-[50%] rounded-full bg-teal-500/20 dark:bg-teal-700/20 blur-[120px] animate-pulse pointer-events-none duration-1000" style={{ animationDelay: '2s' }} />
                <Loader2 className="w-10 h-10 text-indigo-500 animate-spin relative z-10" />
            </div>
        );
    }

    if (!isAuthenticated) {
        return (
            <div className="min-h-screen flex items-center justify-center p-4 transition-colors relative overflow-hidden bg-slate-50 dark:bg-slate-900">
                <div className="absolute top-[-20%] left-[-10%] w-[50%] h-[50%] rounded-full bg-indigo-500/20 dark:bg-indigo-600/20 blur-[120px] animate-pulse pointer-events-none duration-1000" />
                <div className="absolute bottom-[-20%] right-[-10%] w-[50%] h-[50%] rounded-full bg-teal-500/20 dark:bg-teal-700/20 blur-[120px] animate-pulse pointer-events-none duration-1000" style={{ animationDelay: '2s' }} />

                <button
                    onClick={() => setDarkMode(!darkMode)}
                    className="absolute top-6 right-6 z-10 group p-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-white dark:hover:bg-white/10 transition-all duration-300"
                >
                    {darkMode ? <Sun className="w-5 h-5 text-yellow-500 group-hover:rotate-90 transition-transform duration-500" /> : <Moon className="w-5 h-5 text-gray-700 group-hover:-rotate-12 transition-transform duration-300" />}
                </button>

                <div className="bg-white/80 dark:bg-slate-800/80 backdrop-blur-2xl border border-gray-200/50 dark:border-white/5 rounded-[2rem] shadow-2xl p-8 sm:p-12 w-full max-w-[440px] relative z-10">
                    <div className="text-center mb-10">
                        <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 mb-6 shadow-lg shadow-indigo-500/30">
                            <Lock className="w-8 h-8 text-white" />
                        </div>
                        <h1 className="text-3xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-gray-900 to-gray-600 dark:from-white dark:to-gray-400 tracking-tight mb-2">Admin Control</h1>
                        <p className="text-sm text-gray-500 dark:text-gray-400 font-medium">Restricted access area</p>
                    </div>

                    <form onSubmit={handleLogin} className="space-y-5">
                        <div>
                            <label className="block text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest mb-2">Email</label>
                            <div className="relative group">
                                <input
                                    type="email"
                                    required
                                    value={emailInput}
                                    onChange={(e) => setEmailInput(e.target.value)}
                                    className="w-full px-5 py-4 rounded-xl border border-gray-200 dark:border-white/5 bg-white/50 dark:bg-black/20 text-gray-900 dark:text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-gray-400 dark:placeholder:text-gray-600"
                                    placeholder="admin@domain.com"
                                    autoFocus
                                />
                            </div>
                        </div>
                        <div>
                            <label className="block text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest mb-2">Password</label>
                            <input
                                type="password"
                                required
                                value={passwordInput}
                                onChange={(e) => setPasswordInput(e.target.value)}
                                className="w-full px-5 py-4 rounded-xl border border-gray-200 dark:border-white/5 bg-white/50 dark:bg-black/20 text-gray-900 dark:text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-gray-400 dark:placeholder:text-gray-600"
                                placeholder="••••••••"
                            />
                            {loginError && (
                                <div className="mt-3 p-3 rounded-lg bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 flex items-center gap-2 text-red-600 dark:text-red-400 text-sm font-medium">
                                    <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0" />
                                    {loginError}
                                </div>
                            )}
                        </div>
                        <button
                            type="submit"
                            disabled={loading}
                            className="w-full relative group overflow-hidden bg-gradient-to-br from-indigo-600 to-purple-600 disabled:opacity-50 text-white font-semibold py-4 px-6 rounded-xl transition-all duration-300 hover:scale-[1.02] shadow-lg shadow-indigo-500/30 mt-4"
                        >
                            <span className="relative z-10 flex items-center justify-center gap-2 font-bold tracking-wide">
                                {loading ? (
                                    <>
                                        <Loader2 className="w-5 h-5 animate-spin" />
                                        Authenticating...
                                    </>
                                ) : (
                                    'Secure Login'
                                )}
                            </span>
                        </button>
                    </form>
                </div>
            </div>
        );
    }

    if (loading) return <div className="p-8">Loading admin panel...</div>;

    return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-900 text-gray-900 dark:text-white transition-colors relative overflow-hidden">
            <div className="absolute top-[-10%] left-1/2 -translate-x-1/2 w-[80%] h-[400px] bg-indigo-500/10 dark:bg-indigo-600/10 blur-[120px] pointer-events-none rounded-full" />
            {/* Edit Modal */}
            {editModalType && editingItem && (
                <div className="fixed inset-0 bg-gray-900/40 dark:bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50 transition-opacity" onMouseDown={closeEditModal}>
                    <div className="bg-white/95 dark:bg-slate-800/95 backdrop-blur-2xl border border-gray-200/50 dark:border-white/10 rounded-[2rem] shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto" onMouseDown={e => e.stopPropagation()}>
                        <div className="p-6 border-b border-gray-200 dark:border-white/10 flex justify-between items-center">
                            <h3 className="text-xl font-extrabold tracking-tight">{getModalTitle()}</h3>
                            <button type="button" onClick={closeEditModal} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors p-2 hover:bg-gray-100 dark:hover:bg-white/5 rounded-full">✕</button>
                        </div>
                        <form onSubmit={(e) => { e.preventDefault(); saveEditModal(); }}>
                            <div className="p-6 space-y-4">
                                {editModalType === 'income' && (
                                    <>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Name</label>
                                            <input type="text" value={editingItem.name} onChange={e => setEditingItem({ ...editingItem, name: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Amount</label>
                                            <input type="number" step="0.01" value={editingItem.amount ?? ''} onChange={e => setEditingItem({ ...editingItem, amount: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('amount', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Sort Order</label>
                                            <input type="number" value={editingItem.sort_order ?? ''} onChange={e => setEditingItem({ ...editingItem, sort_order: cleanNumericInput(e.target.value) })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                    </>
                                )}
                                {editModalType === 'banking' && (
                                    <>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Name</label>
                                            <input type="text" value={editingItem.name} onChange={e => setEditingItem({ ...editingItem, name: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Bank</label>
                                            <input type="text" value={editingItem.bank} onChange={e => setEditingItem({ ...editingItem, bank: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Account</label>
                                            <input type="text" value={editingItem.account || ''} onChange={e => setEditingItem({ ...editingItem, account: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Balance</label>
                                            <input type="number" step="0.01" value={editingItem.balance ?? ''} onChange={e => setEditingItem({ ...editingItem, balance: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('balance', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Sort Order</label>
                                            <input type="number" value={editingItem.sort_order ?? ''} onChange={e => setEditingItem({ ...editingItem, sort_order: cleanNumericInput(e.target.value) })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        {editingItem.plaid_access_token && (
                                            <div className="pt-4 border-t border-gray-100 dark:border-white/10 mt-2">
                                                <div className="flex items-center justify-between p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl">
                                                    <div>
                                                        <div className="text-[10px] uppercase font-black text-emerald-600 dark:text-emerald-400 mb-1">Plaid Connected</div>
                                                        <div className="text-[10px] font-mono text-gray-400 truncate w-32">{editingItem.plaid_account_id}</div>
                                                    </div>
                                                    <button type="button" onClick={() => { if(confirm('Disconnect Plaid?')) setEditingItem({...editingItem, plaid_access_token: null, plaid_item_id: null, plaid_account_id: null, last_plaid_sync: null}); }} className="px-3 py-1.5 text-[10px] font-black uppercase tracking-wider bg-red-600 text-white rounded-lg hover:bg-red-500 transition-all">Disconnect</button>
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )}
                                {editModalType === 'investment' && (
                                    <>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Type</label>
                                            <input type="text" value={editingItem.type} onChange={e => setEditingItem({ ...editingItem, type: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Brokerage</label>
                                            <input type="text" value={editingItem.brokerage} onChange={e => setEditingItem({ ...editingItem, brokerage: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Account</label>
                                            <input type="text" value={editingItem.account || ''} onChange={e => setEditingItem({ ...editingItem, account: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Balance</label>
                                            <input type="number" step="0.01" value={editingItem.balance ?? ''} onChange={e => setEditingItem({ ...editingItem, balance: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('balance', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Interest Accrued</label>
                                            <input type="number" step="0.01" value={editingItem.interest_accrued ?? ''} onChange={e => setEditingItem({ ...editingItem, interest_accrued: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('interest_accrued', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Sort Order</label>
                                            <input type="number" value={editingItem.sort_order ?? ''} onChange={e => setEditingItem({ ...editingItem, sort_order: cleanNumericInput(e.target.value) })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                        </div>
                                        {editingItem.plaid_access_token && (
                                            <div className="pt-4 border-t border-gray-100 dark:border-white/10 mt-2">
                                                <div className="flex items-center justify-between p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl">
                                                    <div>
                                                        <div className="text-[10px] uppercase font-black text-emerald-600 dark:text-emerald-400 mb-1">Plaid Connected</div>
                                                        <div className="text-[10px] font-mono text-gray-400 truncate w-32">{editingItem.plaid_account_id}</div>
                                                    </div>
                                                    <button type="button" onClick={() => { if(confirm('Disconnect Plaid?')) setEditingItem({...editingItem, plaid_access_token: null, plaid_item_id: null, plaid_account_id: null, last_plaid_sync: null}); }} className="px-3 py-1.5 text-[10px] font-black uppercase tracking-wider bg-red-600 text-white rounded-lg hover:bg-red-500 transition-all">Disconnect</button>
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )}
                                {editModalType === 'card' && (
                                    <>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Issuer</label>
                                                <input type="text" value={editingItem.issuer} onChange={e => setEditingItem({ ...editingItem, issuer: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Card Name</label>
                                                <input type="text" value={editingItem.name} onChange={e => setEditingItem({ ...editingItem, name: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Credit Limit</label>
                                                <input type="number" step="0.01" value={editingItem.credit_limit ?? ''} onChange={e => setEditingItem({ ...editingItem, credit_limit: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('credit_limit', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Due Date</label>
                                                <input type="date" value={editingItem.due_date || ''} onChange={e => setEditingItem({ ...editingItem, due_date: e.target.value || null })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Current Balance</label>
                                                <input type="number" step="0.01" value={editingItem.current_balance ?? ''} onChange={e => setEditingItem({ ...editingItem, current_balance: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('current_balance', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Payment Due</label>
                                                <input type="number" step="0.01" value={editingItem.payment_due ?? ''} onChange={e => setEditingItem({ ...editingItem, payment_due: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('payment_due', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                        </div>
                                        <div>
                                            <label className="block text-sm font-medium mb-1">Payment Due Sync Mode</label>
                                            <select
                                                value={editingItem.payment_mode || 'statement'}
                                                onChange={e => setEditingItem({ ...editingItem, payment_mode: e.target.value as CreditCardPaymentMode })}
                                                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700"
                                            >
                                                <option value="statement">Statement Balance (Plaid)</option>
                                                <option value="minimum">Minimum Payment Due (Plaid)</option>
                                                <option value="manual">Manual Override (Keep Custom Amount)</option>
                                            </select>
                                            <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">
                                                {editingItem.payment_mode === 'manual'
                                                    ? 'Plaid still syncs Current Balance & Due Date, but leaves your Payment Due untouched.'
                                                    : editingItem.payment_mode === 'minimum'
                                                    ? 'Plaid syncs the Minimum Payment Due (and Due Date) from Liabilities.'
                                                    : 'Plaid syncs the Last Statement Balance (and Due Date) from Liabilities.'}
                                            </p>
                                        </div>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Sort Order</label>
                                                <input type="number" value={editingItem.sort_order ?? ''} onChange={e => setEditingItem({ ...editingItem, sort_order: cleanNumericInput(e.target.value) })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div className="flex items-center pt-6">
                                                <input type="checkbox" checked={editingItem.paid} onChange={e => setEditingItem({ ...editingItem, paid: e.target.checked })} className="w-5 h-5 text-indigo-600 rounded mr-2" />
                                                <label className="text-sm font-medium">Paid</label>
                                            </div>
                                        </div>
                                        <div className="pt-2 border-t border-gray-200 dark:border-white/10">
                                            <label className="block text-sm font-medium mb-1">
                                                Plaid Transaction Match Keyword <span className="text-xs text-gray-400 font-normal">(Checking Auto-Check)</span>
                                            </label>
                                            <input
                                                type="text"
                                                value={editingItem.plaid_match || ''}
                                                onChange={e => setEditingItem({ ...editingItem, plaid_match: e.target.value })}
                                                placeholder={`Defaults to "${editingItem.issuer || ''} / ${editingItem.name || 'Card'}"`}
                                                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 font-mono text-sm"
                                            />
                                            <p className="text-[11px] text-gray-400 mt-1">
                                                Case-insensitive substring (or comma-separated keywords) matched against checking account transactions.
                                            </p>
                                        </div>
                                        {editingItem.plaid_access_token && (
                                            <div className="pt-4 border-t border-gray-100 dark:border-white/10 mt-2">
                                                <div className="flex items-center justify-between p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl">
                                                    <div>
                                                        <div className="text-[10px] uppercase font-black text-emerald-600 dark:text-emerald-400 mb-1">Plaid Connected</div>
                                                        <div className="text-[10px] font-mono text-gray-400 truncate w-32">{editingItem.plaid_account_id}</div>
                                                    </div>
                                                    <button type="button" onClick={() => { if(confirm('Disconnect Plaid?')) setEditingItem({...editingItem, plaid_access_token: null, plaid_item_id: null, plaid_account_id: null, last_plaid_sync: null}); }} className="px-3 py-1.5 text-[10px] font-black uppercase tracking-wider bg-red-600 text-white rounded-lg hover:bg-red-500 transition-all">Disconnect</button>
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )}
                                {editModalType === 'bill' && (
                                    <>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Category</label>
                                                <input type="text" value={editingItem.category} onChange={e => setEditingItem({ ...editingItem, category: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Provider</label>
                                                <input type="text" value={editingItem.name} onChange={e => setEditingItem({ ...editingItem, name: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Frequency</label>
                                                <select value={editingItem.frequency} onChange={e => setEditingItem({ ...editingItem, frequency: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700">
                                                    <option value="Monthly">Monthly</option>
                                                    <option value="Weekly">Weekly</option>
                                                    <option value="Yearly">Yearly</option>
                                                    <option value="Biannual">Biannual</option>
                                                </select>
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Amount</label>
                                                <input type="number" step="0.01" value={editingItem.amount ?? ''} onChange={e => setEditingItem({ ...editingItem, amount: cleanNumericInput(e.target.value) })} onBlur={e => formatFieldToTwoDecimals('amount', e.target.value, e.currentTarget)} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Due Date</label>
                                                <input type="date" value={editingItem.due_date || ''} onChange={e => setEditingItem({ ...editingItem, due_date: e.target.value || null })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Source</label>
                                                <select value={editingItem.source || ''} onChange={e => setEditingItem({ ...editingItem, source: e.target.value })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700">
                                                    <option value="">Select Source</option>
                                                    {billSourceOptions.map(src => (
                                                        <option key={src} value={src}>
                                                            {src === 'Checking' ? 'Checking (Primary)' : src}
                                                        </option>
                                                    ))}
                                                </select>
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-sm font-medium mb-1">Sort Order</label>
                                                <input type="number" value={editingItem.sort_order ?? ''} onChange={e => setEditingItem({ ...editingItem, sort_order: cleanNumericInput(e.target.value) })} className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700" />
                                            </div>
                                            <div className="flex items-center pt-6">
                                                <input type="checkbox" checked={editingItem.paid} onChange={e => setEditingItem({ ...editingItem, paid: e.target.checked })} className="w-5 h-5 text-indigo-600 rounded mr-2" />
                                                <label className="text-sm font-medium">Paid</label>
                                            </div>
                                        </div>
                                        {isCheckingBillSource(editingItem.source, bankingAccounts) && (
                                            <div className="pt-2 border-t border-gray-200 dark:border-white/10">
                                                <label className="block text-sm font-medium mb-1">
                                                    Plaid Transaction Match Keyword <span className="text-xs text-gray-400 font-normal">(Checking Auto-Check)</span>
                                                </label>
                                                <input
                                                    type="text"
                                                    value={editingItem.plaid_match || ''}
                                                    onChange={e => setEditingItem({ ...editingItem, plaid_match: e.target.value })}
                                                    placeholder={`Defaults to "${editingItem.name || 'Provider'}" — e.g. ELECTRIC, WIRELESS`}
                                                    className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 font-mono text-sm"
                                                />
                                                <p className="text-[11px] text-gray-400 mt-1">
                                                    Case-insensitive substring (or comma-separated keywords) matched against checking account transactions.
                                                </p>
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                            <div className="p-6 border-t border-gray-200 dark:border-white/10 flex justify-between items-center">
                                <button
                                    type="button"
                                    onClick={() => {
                                        const tableName = editModalType === 'card' ? 'credit_cards' : editModalType === 'investment' ? 'investments' : editModalType === 'bill' ? 'bills' : editModalType || '';
                                        if (editingItem?.id && confirm('Are you sure you want to delete this item?')) {
                                            deleteItem(tableName as any, editingItem.id);
                                            closeEditModal();
                                        }
                                    }}
                                    className="p-3 text-red-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-xl transition-colors ring-1 ring-inset ring-red-500/20"
                                    title="Delete"
                                >
                                    <Trash2 className="w-5 h-5" />
                                </button>
                                <div className="flex gap-3">
                                    <button type="button" onClick={closeEditModal} className="px-5 py-2.5 text-sm font-bold text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-white/5 rounded-xl transition-colors">Cancel</button>
                                    <button type="submit" disabled={savingId === editingItem?.id} className="px-5 py-2.5 text-sm font-bold bg-indigo-600 text-white rounded-xl hover:bg-indigo-500 shadow-lg shadow-indigo-500/30 disabled:opacity-50 transition-all">
                                        {savingId === editingItem?.id ? 'Saving...' : 'Save Changes'}
                                    </button>
                                </div>
                            </div>
                        </form>
                    </div>
                </div>
            )}
            <div className="max-w-7xl mx-auto p-3 sm:p-6 lg:p-8 relative z-10">
                <Link to="/" className="inline-flex items-center text-indigo-600 dark:text-indigo-400 hover:text-indigo-500 dark:hover:text-indigo-300 font-bold tracking-wide mb-6 sm:mb-8 group transition-colors">
                    <ChevronLeft className="w-5 h-5 mr-1 group-hover:-translate-x-1 transition-transform" /> Back to Dashboard
                </Link>

                <div className="flex justify-between items-center mb-6 sm:mb-8 gap-3">
                    <h1 className="text-2xl sm:text-3xl md:text-4xl font-black tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-gray-900 to-gray-500 dark:from-white dark:to-gray-400">
                        Admin Control Center
                    </h1>
                    <div className="flex items-center gap-2 sm:gap-3 shrink-0">
                        <button
                            onClick={() => {
                                setHistoryMonthFilter('all');
                                setShowHistoryModal(true);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-white dark:hover:bg-white/10 text-xs sm:text-sm font-bold text-gray-700 dark:text-gray-200 transition-all duration-300"
                            title="View Monthly Payment History"
                        >
                            <History className="w-4 h-4 text-indigo-500" />
                            <span>History</span>
                        </button>
                        <button
                            onClick={() => setDarkMode(!darkMode)}
                            className="group p-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-white dark:hover:bg-white/10 transition-all duration-300"
                            title="Toggle Dark Mode"
                        >
                            {darkMode ? <Sun className="w-5 h-5 text-yellow-500 group-hover:rotate-90 transition-transform duration-500" /> : <Moon className="w-5 h-5 text-gray-700 group-hover:-rotate-12 transition-transform duration-300" />}
                        </button>
                        <button
                            onClick={handleLogout}
                            className="group p-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400 transition-all duration-300"
                            title="Sign Out"
                        >
                            <LogOut className="w-5 h-5 text-gray-500 dark:text-gray-400 group-hover:text-red-500 transition-colors" />
                        </button>
                    </div>
                </div>

                {/* Plaid Status Summary */}
                <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-5 mb-4 sm:mb-5">
                    <div className="col-span-2 lg:col-span-1 overflow-hidden bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-white/5 p-4 sm:p-5 rounded-3xl shadow-lg flex flex-col justify-between">
                        <div className="flex items-center gap-2">
                            <div className="w-2 h-2 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)] animate-pulse shrink-0" />
                            <span className="text-[10px] font-black uppercase tracking-[0.15em] text-emerald-600 dark:text-emerald-400 truncate">Plaid Engine Status</span>
                        </div>
                        <div className="flex flex-col mt-3">
                            <span className="text-2xl sm:text-3xl font-black text-gray-900 dark:text-white leading-none">
                                {[...bankingAccounts, ...creditCards, ...investments].filter(a => a.plaid_access_token).length}
                            </span>
                            <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider mt-1">Connected Accounts</span>
                        </div>
                        <div className="mt-3 pt-3 border-t border-gray-100 dark:border-white/5 flex items-center justify-between">
                            <div className="text-[10px] font-bold text-gray-500 uppercase tracking-tight">
                                Items: {new Set([...bankingAccounts.map(a => a.plaid_item_id), ...creditCards.map(a => a.plaid_item_id), ...investments.map(a => a.plaid_item_id)].filter(Boolean)).size} / 100
                            </div>
                            <div className="w-14 h-1 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden">
                                <div
                                    className="h-full bg-emerald-500 transition-all duration-1000"
                                    style={{ width: `${Math.min(100, (new Set([...bankingAccounts.map(a => a.plaid_item_id), ...creditCards.map(a => a.plaid_item_id), ...investments.map(a => a.plaid_item_id)].filter(Boolean)).size / 100) * 100)}%` }}
                                />
                            </div>
                        </div>
                    </div>
                    <ManagePlaidConnections onSuccess={() => fetchData(true)} />
                    <SyncPlaidBalances onSuccess={() => fetchData(true)} variant="card" />
                    <PlaidLink onSuccess={() => fetchData(true)} table="banking" variant="card" />
                    <SyncCheckingBills onSuccess={() => fetchData(true)} variant="card" />
                </div>

                {/* Plaid & Checking Auto-Sync Configuration Bar */}
                <div className="overflow-hidden bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-white/5 rounded-3xl p-3.5 sm:p-4 shadow-lg mb-8 sm:mb-12">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:items-center lg:justify-between gap-2.5 xl:gap-3">
                        {/* Column 1: Title + Last Sync Timestamp */}
                        <div className="sm:col-span-2 lg:col-span-1 flex items-center gap-2 shrink-0">
                            <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 shrink-0">
                                <Settings2 className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                                <div className="text-[11px] font-black uppercase tracking-wider text-gray-900 dark:text-white flex items-center gap-1.5 whitespace-nowrap">
                                    Auto-Sync Config
                                    {configSaving && <Loader2 className="w-3 h-3 animate-spin text-emerald-500 shrink-0" />}
                                </div>
                                <div className="flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400 mt-0.5 whitespace-nowrap">
                                    <Clock className="w-3 h-3 text-emerald-500 shrink-0" />
                                    <span className="font-mono font-semibold text-gray-700 dark:text-gray-200 whitespace-nowrap">
                                        {plaidSyncConfig.lastSyncAt
                                            ? formatPlaidSyncTimestamp(plaidSyncConfig.lastSyncAt)
                                            : 'Not synced yet'}
                                    </span>
                                </div>
                            </div>
                        </div>

                        {/* Column 2: Checking Auto-Pay Sync */}
                        <label className="lg:flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-gray-50/80 dark:bg-slate-900/50 border border-gray-200/60 dark:border-white/5 cursor-pointer select-none">
                            <div className="flex flex-col min-w-0">
                                <span className="text-xs font-bold text-gray-800 dark:text-gray-200 whitespace-nowrap">Checking Auto-Pay</span>
                                <span className="text-[10px] text-gray-400 whitespace-nowrap">Bills & credit cards</span>
                            </div>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={plaidSyncConfig.autoSyncBills}
                                onClick={() => handleUpdatePlaidConfig({ autoSyncBills: !plaidSyncConfig.autoSyncBills })}
                                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${
                                    plaidSyncConfig.autoSyncBills ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-slate-700'
                                }`}
                            >
                                <span
                                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                                        plaidSyncConfig.autoSyncBills ? 'translate-x-5' : 'translate-x-0'
                                    }`}
                                />
                            </button>
                        </label>

                        {/* Column 3: Sync Plaid Account Balances */}
                        <label className="lg:flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-gray-50/80 dark:bg-slate-900/50 border border-gray-200/60 dark:border-white/5 cursor-pointer select-none">
                            <div className="flex flex-col min-w-0">
                                <span className="text-xs font-bold text-gray-800 dark:text-gray-200 whitespace-nowrap">Plaid Balances</span>
                                <span className="text-[10px] text-gray-400 whitespace-nowrap">All linked accounts</span>
                            </div>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={plaidSyncConfig.autoSyncBalances}
                                onClick={() => handleUpdatePlaidConfig({ autoSyncBalances: !plaidSyncConfig.autoSyncBalances })}
                                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${
                                    plaidSyncConfig.autoSyncBalances ? 'bg-sky-500' : 'bg-gray-300 dark:bg-slate-700'
                                }`}
                            >
                                <span
                                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                                        plaidSyncConfig.autoSyncBalances ? 'translate-x-5' : 'translate-x-0'
                                    }`}
                                />
                            </button>
                        </label>

                        {/* Column 4: Daily Sync Time Picker */}
                        <div className="lg:flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-gray-50/80 dark:bg-slate-900/50 border border-gray-200/60 dark:border-white/5">
                            <div className="flex flex-col min-w-0">
                                <span className="text-xs font-bold text-gray-800 dark:text-gray-200 whitespace-nowrap">Sync Time</span>
                                <span className="text-[10px] text-gray-400 whitespace-nowrap">Daily (ET)</span>
                            </div>
                            <input
                                type="time"
                                value={plaidSyncConfig.syncTime || '07:00'}
                                onChange={e => handleUpdatePlaidConfig({ syncTime: e.target.value })}
                                disabled={!plaidSyncConfig.autoSyncBills && !plaidSyncConfig.autoSyncBalances}
                                className="px-2 py-1 rounded-xl text-xs font-mono font-bold bg-white dark:bg-slate-800 border border-gray-200 dark:border-white/10 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:opacity-50 shrink-0"
                            />
                        </div>

                        {/* Column 5: Banking Balance Type (Available vs Settled) */}
                        <div className="lg:flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-gray-50/80 dark:bg-slate-900/50 border border-gray-200/60 dark:border-white/5">
                            <div className="flex flex-col min-w-0">
                                <span className="text-xs font-bold text-gray-800 dark:text-gray-200 whitespace-nowrap">Checking Balance</span>
                                <span className="text-[10px] text-gray-400 whitespace-nowrap">Deduct processing</span>
                            </div>
                            <div className="inline-flex rounded-xl p-0.5 bg-gray-200/70 dark:bg-slate-800 border border-gray-200/50 dark:border-white/5 shrink-0">
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (plaidSyncConfig.bankingBalanceMode !== 'available') {
                                            handleUpdatePlaidConfig({ bankingBalanceMode: 'available' }, true);
                                        }
                                    }}
                                    className={`px-2 py-1 rounded-lg text-[11px] font-bold transition-all whitespace-nowrap ${
                                        plaidSyncConfig.bankingBalanceMode !== 'current'
                                            ? 'bg-emerald-600 text-white shadow-sm'
                                            : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                    title="Sync Available Balance (deducts pending/processing transactions)"
                                >
                                    Available
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (plaidSyncConfig.bankingBalanceMode !== 'current') {
                                            handleUpdatePlaidConfig({ bankingBalanceMode: 'current' }, true);
                                        }
                                    }}
                                    className={`px-2 py-1 rounded-lg text-[11px] font-bold transition-all whitespace-nowrap ${
                                        plaidSyncConfig.bankingBalanceMode === 'current'
                                            ? 'bg-indigo-600 text-white shadow-sm'
                                            : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-white'
                                    }`}
                                    title="Sync Current/Settled Balance (posted transactions only)"
                                >
                                    Settled
                                </button>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Income Section */}
                <section className="mb-8 sm:mb-12">
                    <div className="flex justify-between items-center mb-4 sm:mb-6 pl-2 border-l-4 border-indigo-500">
                        <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight ml-2">Income</h2>
                        <button onClick={addNewIncome} className="flex items-center bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide transition-all shadow-lg shadow-indigo-500/30">
                            <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 mr-1.5 sm:mr-2" /> Add Income
                        </button>
                    </div>

                    {/* Paycheck & Benefit Schedule Settings */}
                    <div className="bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-slate-700/50 rounded-2xl p-4 sm:p-5 shadow-md mb-4">
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                            <div>
                                <h3 className="text-sm font-extrabold text-gray-900 dark:text-white tracking-tight">Paycheck &amp; Benefit Schedule</h3>
                                <p className="text-xs text-gray-500 dark:text-gray-400">Configure how employer paychecks and optional Social Security deposits are projected.</p>
                            </div>
                            {incomeScheduleSaving && (
                                <span className="text-xs font-bold text-indigo-500">Saving...</span>
                            )}
                            {!incomeScheduleSaving && incomeScheduleSaved && (
                                <span className="text-xs font-bold text-emerald-500">Saved</span>
                            )}
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div>
                                <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                                    Paycheck Frequency
                                </label>
                                <select
                                    value={incomeScheduleConfig.paycheckFrequency}
                                    onChange={(e) => handleUpdateIncomeSchedule({ paycheckFrequency: e.target.value as IncomeScheduleConfig['paycheckFrequency'] })}
                                    className="w-full px-3 py-2 text-xs sm:text-sm font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-slate-900/80 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                                >
                                    {PAYCHECK_FREQUENCY_OPTIONS.map((opt) => (
                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                    ))}
                                </select>
                            </div>

                            {(incomeScheduleConfig.paycheckFrequency === 'biweekly' || incomeScheduleConfig.paycheckFrequency === 'weekly') && (
                                <div>
                                    <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                                        Anchor Payday Date
                                    </label>
                                    <input
                                        type="date"
                                        value={incomeScheduleConfig.paycheckReferenceDate}
                                        onChange={(e) => handleUpdateIncomeSchedule({ paycheckReferenceDate: e.target.value })}
                                        className="w-full px-3 py-2 text-xs sm:text-sm font-mono font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-slate-900/80 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                                    />
                                </div>
                            )}

                            {incomeScheduleConfig.paycheckFrequency === 'monthly' && (
                                <div>
                                    <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                                        Pay Day of Month (1–31; 31 = Last Day)
                                    </label>
                                    <input
                                        type="number"
                                        min={1}
                                        max={31}
                                        value={incomeScheduleConfig.paycheckMonthlyDay}
                                        onChange={(e) => handleUpdateIncomeSchedule({ paycheckMonthlyDay: Number.parseInt(e.target.value, 10) || 1 })}
                                        className="w-full px-3 py-2 text-xs sm:text-sm font-mono font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-slate-900/80 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                                    />
                                </div>
                            )}

                            {incomeScheduleConfig.paycheckFrequency === 'semimonthly_custom' && (
                                <div>
                                    <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                                        Two Pay Days (1–31; 31 = Last Day)
                                    </label>
                                    <div className="flex gap-2">
                                        <input
                                            type="number"
                                            min={1}
                                            max={31}
                                            value={incomeScheduleConfig.paycheckSemiMonthlyDays[0]}
                                            onChange={(e) => handleUpdateIncomeSchedule({
                                                paycheckSemiMonthlyDays: [
                                                    Number.parseInt(e.target.value, 10) || 1,
                                                    incomeScheduleConfig.paycheckSemiMonthlyDays[1],
                                                ],
                                            })}
                                            className="w-1/2 px-3 py-2 text-xs sm:text-sm font-mono font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-slate-900/80 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                                        />
                                        <input
                                            type="number"
                                            min={1}
                                            max={31}
                                            value={incomeScheduleConfig.paycheckSemiMonthlyDays[1]}
                                            onChange={(e) => handleUpdateIncomeSchedule({
                                                paycheckSemiMonthlyDays: [
                                                    incomeScheduleConfig.paycheckSemiMonthlyDays[0],
                                                    Number.parseInt(e.target.value, 10) || 15,
                                                ],
                                            })}
                                            className="w-1/2 px-3 py-2 text-xs sm:text-sm font-mono font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-slate-900/80 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                                        />
                                    </div>
                                </div>
                            )}

                            {(incomeScheduleConfig.paycheckFrequency === 'semimonthly_1_15' ||
                                incomeScheduleConfig.paycheckFrequency === 'semimonthly_15_last' ||
                                incomeScheduleConfig.paycheckFrequency === 'semimonthly_custom' ||
                                incomeScheduleConfig.paycheckFrequency === 'monthly') && (
                                <div className="flex items-end pb-1.5">
                                    <label className="inline-flex items-center gap-2 text-xs font-medium text-gray-700 dark:text-gray-300 cursor-pointer select-none">
                                        <input
                                            type="checkbox"
                                            checked={incomeScheduleConfig.adjustWeekendToFriday}
                                            onChange={(e) => handleUpdateIncomeSchedule({ adjustWeekendToFriday: e.target.checked })}
                                            className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                                        />
                                        Shift weekend paydays to Friday
                                    </label>
                                </div>
                            )}

                            {incomeScheduleConfig.paycheckFrequency === 'none' && (
                                <div className="flex items-end pb-2">
                                    <span className="text-xs text-gray-500 dark:text-gray-400">
                                        No recurring employer paychecks will be added to projections.
                                    </span>
                                </div>
                            )}

                            <div>
                                <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                                    Social Security / SSA Schedule
                                </label>
                                <select
                                    value={incomeScheduleConfig.socialSecuritySchedule}
                                    onChange={(e) => handleUpdateIncomeSchedule({ socialSecuritySchedule: e.target.value as IncomeScheduleConfig['socialSecuritySchedule'] })}
                                    className="w-full px-3 py-2 text-xs sm:text-sm font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-slate-900/80 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                                >
                                    {SOCIAL_SECURITY_SCHEDULE_OPTIONS.map((opt) => (
                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                    ))}
                                </select>
                            </div>
                        </div>
                    </div>
                    <div className="bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-slate-700/50 rounded-2xl sm:rounded-[2rem] shadow-xl overflow-x-auto mt-4">
                        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={(e) => handleDragEnd(e, income, setIncome, 'income')}>
                            <table className="w-full text-xs sm:text-base text-left">
                                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                                    <tr>
                                        <th className="px-1 sm:px-2 py-3 sm:py-4 w-7 sm:w-10"></th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest">Name</th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-right sm:text-center">Amount</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                                    <SortableContext items={income.map(i => i.id)} strategy={verticalListSortingStrategy}>
                                        {income.map((item) => (
                                            <SortableRow
                                                key={item.id}
                                                id={item.id}
                                                className={`hover:bg-indigo-50/50 dark:hover:bg-white/5 cursor-pointer transition-colors`}
                                                onClick={() => openEditModal('income', item)}
                                            >
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-medium">{item.name}</td>
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-mono text-right sm:text-center whitespace-nowrap">${item.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
                                            </SortableRow>
                                        ))}
                                    </SortableContext>
                                </tbody>
                            </table>
                        </DndContext>
                    </div>
                </section>

                {/* Banking Section */}
                <section className="mb-8 sm:mb-12">
                    <div className="flex justify-between items-center mb-4 sm:mb-6 pl-2 border-l-4 border-indigo-500">
                        <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight ml-2">Banking</h2>
                        <div className="flex gap-2 sm:gap-4">
                            <button onClick={addNewBankingAccount} className="flex items-center bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide transition-all shadow-lg shadow-indigo-500/30">
                                <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 mr-1.5 sm:mr-2" /> Add Account
                            </button>
                        </div>
                    </div>
                    <div className="bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-slate-700/50 rounded-2xl sm:rounded-[2rem] shadow-xl overflow-x-auto mt-4">
                        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={(e) => handleDragEnd(e, bankingAccounts, setBankingAccounts, 'banking')}>
                            <table className="w-full text-xs sm:text-base text-left">
                                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                                    <tr>
                                        <th className="px-1 sm:px-2 py-3 sm:py-4 w-7 sm:w-10"></th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest">Name</th>
                                        <th className="hidden sm:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Bank</th>
                                        <th className="hidden sm:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest text-center">Account</th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-right sm:text-center">Balance</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                                    <SortableContext items={bankingAccounts.map(a => a.id)} strategy={verticalListSortingStrategy}>
                                        {bankingAccounts.map((account) => (
                                            <SortableRow
                                                key={account.id}
                                                id={account.id}
                                                className={`hover:bg-indigo-50/50 dark:hover:bg-white/5 cursor-pointer transition-colors`}
                                                onClick={() => openEditModal('banking', account)}
                                            >
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-medium">
                                                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                                        <span>{account.name}</span>
                                                        {account.plaid_access_token ? (
                                                            <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-500/20 text-[9px] sm:text-[10px] font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-tighter">
                                                                <span className="w-1 h-1 rounded-full bg-emerald-500 animate-pulse" />
                                                                Live
                                                            </span>
                                                        ) : null}
                                                    </div>
                                                    <div className="text-[11px] text-gray-400 dark:text-gray-500 font-normal mt-0.5 sm:hidden">
                                                        {account.bank}{account.account ? ` · ${account.account}` : ''}
                                                    </div>
                                                    {account.last_plaid_sync && (
                                                        <div className="text-[10px] text-gray-400 dark:text-gray-500 font-normal mt-0.5">
                                                            Synced {formatPlaidSyncTimestamp(account.last_plaid_sync)}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="hidden sm:table-cell px-4 py-4">{account.bank}</td>
                                                <td className="hidden sm:table-cell px-4 py-4 font-mono text-sm text-gray-400 dark:text-gray-500 text-center">{account.account || (account.plaid_account_id ? 'Plaid ID' : '—')}</td>
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-mono text-right sm:text-center whitespace-nowrap">${account.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
                                            </SortableRow>
                                        ))}
                                    </SortableContext>
                                </tbody>
                            </table>
                        </DndContext>
                    </div>
                </section>

                {/* Investments Section */}
                <section className="mb-8 sm:mb-12">
                    <div className="flex justify-between items-center mb-4 sm:mb-6 pl-2 border-l-4 border-indigo-500">
                        <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight ml-2">Investments</h2>
                        <div className="flex gap-2 sm:gap-4">
                            <button onClick={addNewInvestment} className="flex items-center bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide transition-all shadow-lg shadow-indigo-500/30">
                                <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 mr-1.5 sm:mr-2" /> Add Investment
                            </button>
                        </div>
                    </div>
                    <div className="bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-slate-700/50 rounded-2xl sm:rounded-[2rem] shadow-xl overflow-x-auto mt-4">
                        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={(e) => handleDragEnd(e, investments, setInvestments, 'investments')}>
                            <table className="w-full text-xs sm:text-base text-left">
                                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                                    <tr>
                                        <th className="px-1 sm:px-2 py-3 sm:py-4 w-7 sm:w-10"></th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest">Type</th>
                                        <th className="hidden sm:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Brokerage</th>
                                        <th className="hidden sm:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest text-center">Account</th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-right sm:text-center">Balance</th>
                                        <th className="px-2 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-right sm:text-center">Interest</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                                    <SortableContext items={investments.map(i => i.id)} strategy={verticalListSortingStrategy}>
                                        {investments.map((investment) => (
                                            <SortableRow
                                                key={investment.id}
                                                id={investment.id}
                                                className={`hover:bg-indigo-50/50 dark:hover:bg-white/5 cursor-pointer transition-colors`}
                                                onClick={() => openEditModal('investment', investment)}
                                            >
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-medium">
                                                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                                        <span>{investment.type}</span>
                                                        {investment.plaid_access_token ? (
                                                            <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-500/20 text-[9px] sm:text-[10px] font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-tighter">
                                                                <span className="w-1 h-1 rounded-full bg-emerald-500 animate-pulse" />
                                                                Live
                                                            </span>
                                                        ) : null}
                                                    </div>
                                                    <div className="text-[11px] text-gray-400 dark:text-gray-500 font-normal mt-0.5 sm:hidden">
                                                        {investment.brokerage}{investment.account ? ` · ${investment.account}` : ''}
                                                    </div>
                                                    {investment.last_plaid_sync && (
                                                        <div className="text-[10px] text-gray-400 dark:text-gray-500 font-normal mt-0.5">
                                                            Synced {formatPlaidSyncTimestamp(investment.last_plaid_sync)}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="hidden sm:table-cell px-4 py-4">{investment.brokerage}</td>
                                                <td className="hidden sm:table-cell px-4 py-4 font-mono text-sm text-gray-400 dark:text-gray-500 text-center">{investment.account || '—'}</td>
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-mono text-right sm:text-center whitespace-nowrap">${investment.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
                                                <td className="px-2 sm:px-4 py-3 sm:py-4 font-mono text-emerald-600 dark:text-emerald-400 text-right sm:text-center whitespace-nowrap">${investment.interest_accrued.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
                                            </SortableRow>
                                        ))}
                                    </SortableContext>
                                </tbody>
                            </table>
                        </DndContext>
                    </div>
                </section>

                {/* Credit Cards Section */}
                <section className="mb-8 sm:mb-12">
                    <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 mb-4 sm:mb-6 pl-2 border-l-4 border-indigo-500">
                        <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight ml-2">Credit Cards</h2>
                        <div className="flex flex-wrap gap-2 sm:gap-3 ml-2 sm:ml-0">
                            <button
                                onClick={syncCardDates}
                                className="bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide shadow-lg shadow-indigo-500/30 transition-all"
                            >
                                Sync Card Dates
                            </button>
                            <button
                                onClick={uncheckAllCards}
                                className="bg-red-600/90 hover:bg-red-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide shadow-lg shadow-red-500/30 transition-all"
                            >
                                Uncheck All Paid
                            </button>
                            <button onClick={addNewCard} className="flex items-center bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide transition-all shadow-lg shadow-indigo-500/30">
                                <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 mr-1.5 sm:mr-2" /> Add Card
                            </button>
                        </div>
                    </div>
                    <div className="bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-slate-700/50 rounded-2xl sm:rounded-[2rem] shadow-xl overflow-x-auto mt-4">
                        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={(e) => handleDragEnd(e, creditCards, setCreditCards, 'credit_cards')}>
                            <table className="w-full text-xs sm:text-base text-left">
                                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                                    <tr>
                                        <th className="px-1 sm:px-2 py-3 sm:py-4 w-7 sm:w-10"></th>
                                        <th className="hidden md:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Issuer</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest">Card</th>
                                        <th className="hidden md:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest text-center">Limit</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">Balance</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">Due</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">Date</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">
                                            <span className="md:hidden">Paid</span>
                                            <span className="hidden md:inline">{currentMonthShort} Paid</span>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                                    <SortableContext items={creditCards.map(c => c.id)} strategy={verticalListSortingStrategy}>
                                        {creditCards.map((card) => {
                                            const { isPaidThisMonth } = getCardEffectivePaid(card);
                                            const isNextCycleDue = Boolean(card.due_date && card.due_date.slice(0, 7) > currentMonthPrefix);
                                            return (
                                            <SortableRow
                                                key={card.id}
                                                id={card.id}
                                                className={`hover:bg-indigo-50/50 dark:hover:bg-white/5 cursor-pointer transition-colors`}
                                                onClick={() => openEditModal('card', card)}
                                            >
                                                <td className="hidden md:table-cell px-4 py-4">{card.issuer}</td>
                                                <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-medium">
                                                    <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400 dark:text-gray-500 md:hidden">
                                                        {card.issuer}
                                                    </div>
                                                    <div className="flex flex-wrap items-center gap-1 sm:gap-2">
                                                        <span className="leading-snug">{card.name}</span>
                                                        {card.plaid_access_token ? (
                                                            <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-500/20 text-[9px] sm:text-[10px] font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-tighter">
                                                                <span className="w-1 h-1 rounded-full bg-emerald-500 animate-pulse" />
                                                                Live
                                                            </span>
                                                        ) : null}
                                                    </div>
                                                    {card.plaid_match && (
                                                        <div className="text-[9px] sm:text-[10px] font-mono text-emerald-600 dark:text-emerald-400 mt-0.5 break-all">
                                                            Match: &quot;{card.plaid_match}&quot;
                                                        </div>
                                                    )}
                                                    {card.last_plaid_sync && (
                                                        <div className="text-[9px] sm:text-[10px] text-gray-400 dark:text-gray-500 font-normal mt-0.5">
                                                            Synced {formatPlaidSyncTimestamp(card.last_plaid_sync)}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="hidden md:table-cell px-4 py-4 font-mono text-center">${card.credit_limit.toLocaleString('en-US', { minimumFractionDigits: 0 })}</td>
                                                <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-mono text-center whitespace-nowrap">${card.current_balance.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
                                                <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-mono text-center whitespace-nowrap">
                                                    <div>${card.payment_due.toLocaleString('en-US', { minimumFractionDigits: 2 })}</div>
                                                    {card.payment_mode === 'manual' && (
                                                        <span className="inline-block mt-0.5 text-[9px] font-sans font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300">
                                                            Manual
                                                        </span>
                                                    )}
                                                    {card.payment_mode === 'minimum' && (
                                                        <span className="inline-block mt-0.5 text-[9px] font-sans font-bold uppercase px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300">
                                                            Min Due
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-mono text-center whitespace-nowrap">
                                                    <div className="inline-flex items-center gap-1">
                                                        <span className="md:hidden">{formatShortDate(card.due_date)}</span>
                                                        <span className="hidden md:inline">{formatDate(card.due_date)}</span>
                                                        {isNextCycleDue && (
                                                            <span className="text-[9px] font-sans font-bold uppercase px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-500/20 text-indigo-600 dark:text-indigo-300">
                                                                Next
                                                            </span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 text-center" onClick={e => e.stopPropagation()}>
                                                    <button
                                                        onClick={() => togglePaid('card', card.id, isPaidThisMonth)}
                                                        disabled={savingId === card.id}
                                                        className="cursor-pointer hover:scale-110 transition-transform disabled:opacity-50"
                                                    >
                                                        {savingId === card.id ? (
                                                            <span className="inline-flex items-center justify-center w-6 h-6 bg-gray-100 dark:bg-gray-700 rounded-full animate-pulse">
                                                                <span className="text-gray-400 text-xs">...</span>
                                                            </span>
                                                        ) : isPaidThisMonth ? (
                                                            <span className="inline-flex items-center justify-center w-6 h-6 bg-emerald-100 dark:bg-emerald-500/20 rounded-full">
                                                                <span className="text-emerald-600 dark:text-emerald-400 text-xs">✓</span>
                                                            </span>
                                                        ) : (
                                                            <span className="inline-flex items-center justify-center w-6 h-6 bg-gray-100 dark:bg-gray-700 rounded-full">
                                                                <span className="text-gray-400 text-xs">○</span>
                                                            </span>
                                                        )}
                                                    </button>
                                                </td>
                                            </SortableRow>
                                            );
                                        })}
                                    </SortableContext>
                                </tbody>
                            </table>
                        </DndContext>
                    </div>
                </section>

                {/* Bills Section */}
                <section>
                    <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3 mb-4 sm:mb-6 pl-2 border-l-4 border-indigo-500">
                        <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight ml-2">Bills</h2>
                        <div className="flex flex-wrap gap-2 sm:gap-3 ml-2 sm:ml-0">
                            <button
                                onClick={syncBillDates}
                                className="bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide shadow-lg shadow-indigo-500/30 transition-all"
                            >
                                Sync Bill Dates
                            </button>
                            <button
                                onClick={uncheckAllBills}
                                className="bg-red-600/90 hover:bg-red-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide shadow-lg shadow-red-500/30 transition-all"
                            >
                                Uncheck All Paid
                            </button>
                            <button onClick={addNewBill} className="flex items-center bg-indigo-600/90 hover:bg-indigo-500 text-white px-3 sm:px-5 py-2 sm:py-2.5 rounded-xl text-xs sm:text-sm font-bold tracking-wide transition-all shadow-lg shadow-indigo-500/30">
                                <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4 mr-1.5 sm:mr-2" /> Add Bill
                            </button>
                        </div>
                    </div>
                    <div className="bg-white/80 dark:bg-slate-800/60 backdrop-blur-xl border border-gray-100 dark:border-slate-700/50 rounded-2xl sm:rounded-[2rem] shadow-xl overflow-x-auto mt-4 mb-24">
                        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={(e) => handleDragEnd(e, bills, setBills, 'bills')}>
                            <table className="w-full text-xs sm:text-base text-left">
                                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                                    <tr>
                                        <th className="px-1 sm:px-2 py-3 sm:py-4 w-7 sm:w-10"></th>
                                        <th className="hidden md:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Category</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest">Provider</th>
                                        <th className="hidden md:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Freq</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">Amount</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">Date</th>
                                        <th className="hidden md:table-cell px-4 py-4 text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest text-center">Source</th>
                                        <th className="px-1.5 sm:px-4 py-3 sm:py-4 text-[10px] sm:text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider sm:tracking-widest text-center">Paid</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                                    <SortableContext items={bills.map(b => b.id)} strategy={verticalListSortingStrategy}>
                                        {bills.map((bill) => {
                                            const getSourceBadge = (source: string | null) => {
                                                if (!source) return null;
                                                const colorClass = getDynamicSourceColor(source, bankingAccounts);
                                                return (
                                                    <span className={`text-[10px] sm:text-xs px-1.5 sm:px-2 py-0.5 sm:py-1 ${colorClass} rounded-full font-medium whitespace-nowrap`}>
                                                        {source}
                                                    </span>
                                                );
                                            };

                                            return (
                                                <SortableRow
                                                    key={bill.id}
                                                    id={bill.id}
                                                    className={`hover:bg-indigo-50/50 dark:hover:bg-white/5 cursor-pointer transition-colors`}
                                                    onClick={() => openEditModal('bill', bill)}
                                                >
                                                    <td className="hidden md:table-cell px-4 py-4 text-sm">{bill.category}</td>
                                                    <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-medium">
                                                        <div className="leading-snug">{bill.name}</div>
                                                        <div className="flex flex-wrap items-center gap-1.5 mt-0.5 md:hidden">
                                                            <span className="text-[10px] text-gray-400 dark:text-gray-500">{bill.category}</span>
                                                            {getSourceBadge(bill.source)}
                                                        </div>
                                                        {isCheckingBillSource(bill.source, bankingAccounts) && bill.plaid_match && (
                                                            <div className="text-[9px] sm:text-[10px] font-mono text-emerald-600 dark:text-emerald-400 mt-0.5 break-all">
                                                                Match: &quot;{bill.plaid_match}&quot;
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td className="hidden md:table-cell px-4 py-4">
                                                        {(() => {
                                                            const freqColors: Record<string, string> = {
                                                                'Monthly': 'bg-indigo-100 dark:bg-indigo-500/20 text-indigo-600 dark:text-indigo-400',
                                                                'Weekly': 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400',
                                                                'Yearly': 'bg-amber-100 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400',
                                                                'Biannual': 'bg-violet-100 dark:bg-violet-500/20 text-violet-600 dark:text-violet-400',
                                                            };
                                                            const colorClass = freqColors[bill.frequency] || 'bg-gray-100 dark:bg-gray-500/20 text-gray-600 dark:text-gray-400';
                                                            return (
                                                                <span className={`text-xs px-2 py-1 ${colorClass} rounded-full font-medium`}>
                                                                    {bill.frequency}
                                                                </span>
                                                            );
                                                        })()}
                                                    </td>
                                                    <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-mono text-center whitespace-nowrap">${bill.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
                                                    <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 font-mono text-center whitespace-nowrap">
                                                        <span className="md:hidden">{formatShortDate(bill.due_date)}</span>
                                                        <span className="hidden md:inline">{formatDate(bill.due_date)}</span>
                                                    </td>
                                                    <td className="hidden md:table-cell px-4 py-4 text-center">{getSourceBadge(bill.source) || <span className="text-gray-400">—</span>}</td>
                                                    <td className="px-1.5 sm:px-4 py-2.5 sm:py-4 text-center" onClick={e => e.stopPropagation()}>
                                                        {(() => {
                                                            const { isPaid } = getBillEffectivePaid(bill);
                                                            return (
                                                                <button
                                                                    onClick={() => togglePaid('bill', bill.id, isPaid)}
                                                                    disabled={savingId === bill.id}
                                                                    className="cursor-pointer hover:scale-110 transition-transform disabled:opacity-50"
                                                                >
                                                                    {savingId === bill.id ? (
                                                                        <span className="inline-flex items-center justify-center w-6 h-6 bg-gray-100 dark:bg-gray-700 rounded-full animate-pulse">
                                                                            <span className="text-gray-400 text-xs">...</span>
                                                                        </span>
                                                                    ) : isPaid ? (
                                                                        <span className="inline-flex items-center justify-center w-6 h-6 bg-emerald-100 dark:bg-emerald-500/20 rounded-full">
                                                                            <span className="text-emerald-600 dark:text-emerald-400 text-xs">✓</span>
                                                                        </span>
                                                                    ) : (
                                                                        <span className="inline-flex items-center justify-center w-6 h-6 bg-gray-100 dark:bg-gray-700 rounded-full">
                                                                            <span className="text-gray-400 text-xs">○</span>
                                                                        </span>
                                                                    )}
                                                                </button>
                                                            );
                                                        })()}
                                                    </td>
                                                </SortableRow>
                                            );
                                        })}
                                    </SortableContext>
                                </tbody>
                            </table>
                        </DndContext>
                    </div>
                </section>

            </div>

            {/* Payment History Modal */}
            {showHistoryModal && (
                <div
                    className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50"
                    onClick={() => setShowHistoryModal(false)}
                >
                    <div
                        className="bg-white dark:bg-slate-800 border border-gray-200 dark:border-white/10 rounded-3xl shadow-2xl max-w-3xl w-full max-h-[85vh] flex flex-col overflow-hidden"
                        onClick={e => e.stopPropagation()}
                    >
                        <div className="p-5 sm:p-6 border-b border-gray-200 dark:border-white/10 flex justify-between items-center gap-3">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 rounded-2xl bg-indigo-500/10 text-indigo-500">
                                    <History className="w-5 h-5" />
                                </div>
                                <div>
                                    <h3 className="text-lg sm:text-xl font-black text-gray-900 dark:text-white">Payment History</h3>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">
                                        Monthly records synced from Checking, Plaid Liabilities, and manual checks
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setShowHistoryModal(false)}
                                className="p-2 rounded-xl hover:bg-gray-100 dark:hover:bg-white/10 text-gray-500 dark:text-gray-400 transition-colors"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="px-5 sm:px-6 py-3 bg-gray-50/80 dark:bg-slate-900/50 border-b border-gray-200 dark:border-white/10 flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-2">
                                <select
                                    value={historyMonthFilter}
                                    onChange={e => setHistoryMonthFilter(e.target.value)}
                                    className="px-3 py-1.5 rounded-xl text-xs font-bold bg-white dark:bg-slate-800 border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-200"
                                >
                                    <option value="all">All Months</option>
                                    {historyMonths.map(m => (
                                        <option key={m} value={m}>{m}</option>
                                    ))}
                                </select>
                                <div className="inline-flex rounded-xl p-0.5 bg-gray-200/70 dark:bg-slate-800 border border-gray-200/50 dark:border-white/5">
                                    {(['all', 'card', 'bill'] as const).map(t => (
                                        <button
                                            key={t}
                                            type="button"
                                            onClick={() => setHistoryTypeFilter(t)}
                                            className={`px-2.5 py-1 rounded-lg text-xs font-bold capitalize transition-all ${
                                                historyTypeFilter === t
                                                    ? 'bg-indigo-600 text-white shadow-sm'
                                                    : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                                            }`}
                                        >
                                            {t === 'all' ? 'All' : t === 'card' ? 'Cards' : 'Bills'}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className="text-xs font-mono text-gray-500 dark:text-gray-400">
                                {filteredHistoryRecords.length} record{filteredHistoryRecords.length === 1 ? '' : 's'}
                            </div>
                        </div>

                        <div className="p-5 sm:p-6 overflow-y-auto space-y-2.5 flex-1">
                            {!paymentRecordsAvailable ? (
                                <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 flex items-start gap-3 text-amber-800 dark:text-amber-300 text-sm">
                                    <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
                                    <div>
                                        <div className="font-bold">Payment history table not initialized yet</div>
                                        <div className="text-xs mt-1 opacity-90">
                                            Run <code className="font-mono px-1 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20">schema.sql</code> in your Supabase SQL Editor to enable persistent monthly payment history.
                                        </div>
                                    </div>
                                </div>
                            ) : filteredHistoryRecords.length === 0 ? (
                                <div className="text-center py-10 text-sm text-gray-500 dark:text-gray-400">
                                    No payment records found for this filter.
                                </div>
                            ) : (
                                filteredHistoryRecords.map(rec => {
                                    const sourceStyle =
                                        rec.source === 'bank_tx' || rec.source === 'bofa_tx'
                                            ? 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                                            : rec.source === 'plaid_liability'
                                            ? 'bg-sky-100 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300'
                                            : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300';
                                    const sourceLabel =
                                        rec.source === 'bank_tx' || rec.source === 'bofa_tx'
                                            ? 'Checking'
                                            : rec.source === 'plaid_liability'
                                            ? 'Plaid'
                                            : 'Manual';
                                    return (
                                        <div
                                            key={rec.id || `${rec.item_type}:${rec.item_id}:${rec.billing_month}`}
                                            className="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-gray-50/80 dark:bg-slate-900/60 border border-gray-200/70 dark:border-white/5"
                                        >
                                            <div className="min-w-0">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="font-bold text-sm text-gray-900 dark:text-white truncate">
                                                        {resolveHistoryItemLabel(rec)}
                                                    </span>
                                                    <span className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded ${sourceStyle}`}>
                                                        {sourceLabel}
                                                    </span>
                                                    {rec.pending && (
                                                        <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300">
                                                            Pending
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 font-mono">
                                                    Cycle: {rec.billing_month}
                                                    {rec.paid_date ? ` · Paid ${formatDate(rec.paid_date)}` : ''}
                                                    {rec.for_due_date ? ` · Due ${formatDate(rec.for_due_date)}` : ''}
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-3 shrink-0">
                                                <div className="font-mono font-bold text-sm text-emerald-600 dark:text-emerald-400">
                                                    ${Number(rec.amount_paid || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                </div>
                                                {rec.id && (
                                                    <button
                                                        type="button"
                                                        onClick={() => deleteHistoryRecord(rec)}
                                                        className="p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                                                        title="Delete record"
                                                    >
                                                        <Trash2 className="w-4 h-4" />
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default Admin;
