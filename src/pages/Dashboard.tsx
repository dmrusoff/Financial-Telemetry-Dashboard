import { useState, useEffect, FormEvent, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { useIdleTimeout } from '../hooks/useIdleTimeout';
import { loadPlaidSyncConfig, runScheduledPlaidSync } from '../components/PlaidLink';
import {
  IncomeScheduleConfig,
  getDefaultIncomeScheduleFromEnv,
  loadIncomeScheduleConfig,
  getPaycheckDatesInRange,
  getNextPaycheckDate as getNextScheduledPaycheckDate,
  getSocialSecurityDatesInRange,
  getPaycheckFrequencyLabel,
} from '../lib/incomeSchedules';
import {
  PaymentRecord,
  isCheckingBillSource,
  toETDateString,
  getCurrentMonthPrefix,
  getMonthOffsetPrefix,
  getMonthPrefix,
  dateToISO,
  fetchPaymentRecordsSafe,
  isCyclePaidForChecklist,
  isCyclePaidForCashFlow,
  getCardDisplayStatus,
  getTrailingCardEstimate,
} from '../lib/paymentCycles';
import { CreditCard, DollarSign, Calendar, TrendingUp, RefreshCw, RotateCcw, FileText, Moon, Sun, Lock, ChevronDown, ChevronUp, Wallet, Info, X, Settings, LogOut, Loader2 } from 'lucide-react';
import { Link } from 'react-router-dom';

interface CreditCard {
  id?: string;
  issuer: string;
  name: string;
  currentBalance: number;
  creditLimit: number;
  paymentDue: number;
  dueDate: string;
  dueDateIso?: string | null;
  lastStatementIssueDate?: string | null;
  paid: boolean;
}

interface Bill {
  id?: string;
  bill: string;
  name: string;
  frequency: string;
  amount: number;
  paid: boolean;
  dueDate: string;
  dueDateIso?: string | null;
  source: string;
}

interface Income {
  id: string;
  name: string;
  amount: number;
}

interface Investment {
  id: string;
  type: string;
  brokerage: string;
  account: string | null;
  balance: number;
  interest_accrued: number;
}

interface BankingSummary {
  id?: string;
  bank?: string | null;
  name?: string | null;
  balance?: number;
}

interface BreakdownItem {
  type: string;
  name: string;
  amount: number;
  dueDate: string;
  reason: string;
  source?: string;
  sortDate?: Date;
}

interface DailyBalancePoint {
  date: Date;
  dayNumber: number;
  dateLabel: string;
  shortDateLabel: string;
  balance: number;
  events: BreakdownItem[];
}

type ProjectionViewKey = 'nextPaycheck' | 'friday' | 'paycheckAfterNext';

interface ProjectionViewData {
  key: ProjectionViewKey;
  title: string;
  shortTitle: string;
  subLabel: string;
  expected: number;
  items: BreakdownItem[];
  dailyPoints: DailyBalancePoint[];
}

const formatCurrency = (amount: number) => {
  const isNegative = amount < 0;
  const formatted = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return isNegative ? `($${formatted})` : `$${formatted}`;
};

interface ExtraTotal {
  label: string;
  subLabel?: string;
  amount: number;
  onClick?: () => void;
}

const BreakdownModal = ({
  isOpen,
  onClose,
  title,
  items,
  totalLabel,
  totalAmount,
  accentColor = "teal",
  primarySubLabel,
  extraTotals
}: {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  items: BreakdownItem[];
  totalLabel: string;
  totalAmount: number;
  accentColor?: "teal" | "orange" | "purple" | "rose" | "violet";
  primarySubLabel?: string;
  extraTotals?: ExtraTotal[];
}) => {
  if (!isOpen) return null;

  const colorMap = {
    teal: "text-teal-600 dark:text-teal-400",
    orange: "text-orange-600 dark:text-orange-400",
    purple: "text-purple-600 dark:text-purple-400",
    rose: "text-rose-600 dark:text-rose-400",
    violet: "text-violet-600 dark:text-violet-400"
  };

  return (
    <div className="fixed inset-0 bg-black/40 dark:bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 transition-opacity" onClick={onClose}>
      <div className="bg-white/90 dark:bg-[#111113]/90 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 rounded-[2rem] shadow-2xl max-w-2xl w-full max-h-[80vh] flex flex-col relative overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="p-6 border-b border-gray-200/50 dark:border-white/5 flex justify-between items-center relative z-10">
          <h3 className="text-2xl font-black tracking-tight text-gray-900 dark:text-white">{title}</h3>
          <button
            onClick={onClose}
            className="p-2 bg-gray-100/50 dark:bg-white/5 hover:bg-gray-200 dark:hover:bg-white/10 rounded-xl transition-colors border border-transparent dark:border-white/5 shadow-sm"
          >
            <X className="w-5 h-5 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-white transition-colors" />
          </button>
        </div>
        <div className="p-6 overflow-y-auto relative z-10">
          <div className="mb-8 bg-gray-50/80 dark:bg-white/5 p-5 rounded-2xl border border-gray-100 dark:border-white/5 shadow-sm">
            <div className="flex justify-between items-center text-lg">
              <div>
                <span className="font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest text-sm">{totalLabel}</span>
                {primarySubLabel && (
                  <p className="text-xs font-bold text-gray-400 dark:text-gray-500 mt-0.5">{primarySubLabel}</p>
                )}
              </div>
              <span className={`text-3xl font-black ${colorMap[accentColor]} tracking-tight`}>
                {formatCurrency(totalAmount)}
              </span>
            </div>
            {extraTotals && extraTotals.map((extra, idx) => (
              <div
                key={idx}
                className={`flex justify-between items-center text-lg mt-4 pt-4 border-t border-gray-200/50 dark:border-white/5 ${extra.onClick ? 'cursor-pointer hover:bg-gray-100/50 dark:hover:bg-white/5 -mx-2 px-2 rounded-xl transition-colors' : ''}`}
                onClick={extra.onClick}
              >
                <div>
                  <span className="font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest text-sm">{extra.label}</span>
                  {extra.subLabel && (
                    <p className="text-xs font-bold text-gray-400 dark:text-gray-500 mt-0.5">{extra.subLabel}</p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {extra.onClick && (
                    <Info className="w-3.5 h-3.5 text-gray-300 dark:text-gray-600" />
                  )}
                  <span className={`text-2xl font-black ${colorMap[accentColor]} tracking-tight opacity-75`}>
                    {formatCurrency(extra.amount)}
                  </span>
                </div>
              </div>
            ))}
          </div>

          {items.length === 0 ? (
            <p className="text-gray-500 dark:text-gray-400 text-center py-8 font-medium">No items were found.</p>
          ) : (
            <div className="space-y-4">
              {items.map((item, index) => (
                <div key={index} className="flex flex-col sm:flex-row justify-between sm:items-center bg-white dark:bg-white/5 p-4 rounded-2xl border border-gray-100 dark:border-white/5 shadow-sm hover:shadow-md transition-shadow">
                  <div className="flex-1">
                    <div className="flex items-center">
                      <span className={`text-[10px] px-2.5 py-1 rounded-full font-black uppercase tracking-widest mr-3 ${item.type === 'Credit Card' ? 'bg-orange-500/10 text-orange-600 dark:text-orange-400' :
                        item.type === 'Bill' ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400' :
                          item.type === 'Deposit' ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' :
                            'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'}`}>
                        {item.type}
                      </span>
                      <span className="font-bold text-gray-900 dark:text-gray-200">{item.name}</span>
                    </div>
                    <div className="text-xs font-medium text-gray-500 dark:text-gray-400 mt-1.5 pl-1">
                      Due: {item.dueDate}{item.reason ? ` • ${item.reason}` : ''}
                    </div>
                  </div>
                  <div className={`font-mono font-bold mt-3 sm:mt-0 text-right text-lg ${item.amount < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                    {item.amount < 0 ? '+' : '-'}{formatCurrency(item.amount)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="p-4 border-t border-gray-200/50 dark:border-white/5 bg-gray-50/50 dark:bg-black/20 rounded-b-[2rem] relative z-10">
          <p className="text-[10px] text-gray-400 dark:text-gray-500 text-center uppercase tracking-widest font-black">
            Data summary as of {new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}
          </p>
        </div>
      </div>
    </div>
  );
};

// Build a smooth monotone cubic Hermite SVG path (Fritsch-Carlson) so flat segments never overshoot
const buildMonotoneCubicPath = (pts: { x: number; y: number }[]) => {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  if (pts.length === 2) return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;

  const n = pts.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const slopes: number[] = [];

  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x;
    dy[i] = pts[i + 1].y - pts[i].y;
    slopes[i] = dx[i] !== 0 ? dy[i] / dx[i] : 0;
  }

  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];

  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (slopes[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const alpha = tangents[i] / slopes[i];
      const beta = tangents[i + 1] / slopes[i];
      const sq = alpha * alpha + beta * beta;
      if (sq > 9) {
        const tau = 3 / Math.sqrt(sq);
        tangents[i] = tau * alpha * slopes[i];
        tangents[i + 1] = tau * beta * slopes[i];
      }
    }
  }

  let path = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const segDx = dx[i] / 3;
    const cp1x = pts[i].x + segDx;
    const cp1y = pts[i].y + tangents[i] * segDx;
    const cp2x = pts[i + 1].x - segDx;
    const cp2y = pts[i + 1].y - tangents[i + 1] * segDx;
    path += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${pts[i + 1].x.toFixed(2)} ${pts[i + 1].y.toFixed(2)}`;
  }
  return path;
};

const ExpectedBalanceModal = ({
  isOpen,
  onClose,
  activeView,
  setActiveView,
  projections,
  oneMonthDailyPoints,
  twoMonthDailyPoints,
  nextMonthOnlyDailyPoints,
  nextMonthLabel,
  includeAllBillSources,
  setIncludeAllBillSources,
  startingBalance,
  bankingAccounts
}: {
  isOpen: boolean;
  onClose: () => void;
  activeView: ProjectionViewKey;
  setActiveView: (view: ProjectionViewKey) => void;
  projections: Record<ProjectionViewKey, ProjectionViewData>;
  oneMonthDailyPoints: DailyBalancePoint[];
  twoMonthDailyPoints: DailyBalancePoint[];
  nextMonthOnlyDailyPoints: DailyBalancePoint[];
  nextMonthLabel: string;
  includeAllBillSources: boolean;
  setIncludeAllBillSources: (val: boolean) => void;
  startingBalance: number;
  bankingAccounts: BankingSummary[];
}) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [chartRangeOverride, setChartRangeOverride] = useState<'30D' | '2M' | 'NEXT_MO' | null>(null);

  if (!isOpen) return null;

  const currentProjection = projections[activeView];
  const points =
    chartRangeOverride === '30D'
      ? oneMonthDailyPoints
      : chartRangeOverride === '2M'
      ? twoMonthDailyPoints
      : chartRangeOverride === 'NEXT_MO'
      ? nextMonthOnlyDailyPoints
      : currentProjection.dailyPoints;

  const svgWidth = 960;
  const svgHeight = 300;
  const padLeft = 48;
  const padRight = 10;
  const padTop = 16;
  const padBottom = 30;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;

  const yAxisStartVal = chartRangeOverride === 'NEXT_MO' ? (points[0]?.balance ?? startingBalance) : startingBalance;
  const balances = points.map(p => p.balance);
  const rawMin = balances.length ? Math.min(...balances, yAxisStartVal, 0) : 0;
  const rawMax = balances.length ? Math.max(...balances, yAxisStartVal, 100) : Math.max(yAxisStartVal, 1000);

  const paddedMax = rawMax * 1.03;
  const paddedMin = rawMin < 0 ? rawMin * 1.05 : 0;
  const candidateSteps = [
    50, 100, 200, 250, 500, 750, 1000, 1250, 1500, 2000, 2500, 3000, 4000, 5000, 7500, 10000, 15000, 20000, 25000, 50000
  ];
  let yStep = candidateSteps[candidateSteps.length - 1];
  for (const s of candidateSteps) {
    const testMin = Math.floor(paddedMin / s) * s;
    const testMax = Math.max(testMin + s, Math.ceil(paddedMax / s) * s);
    const numIntervals = Math.round((testMax - testMin) / s);
    if (numIntervals <= 5) {
      yStep = s;
      break;
    }
  }
  const yMin = Math.floor(paddedMin / yStep) * yStep;
  const yMax = Math.max(yMin + yStep * 2, Math.ceil(paddedMax / yStep) * yStep);

  const yTicks: number[] = [];
  for (let v = yMin; v <= yMax + 0.001; v += yStep) {
    yTicks.push(Math.round(v));
  }

  const getX = (idx: number) => {
    if (points.length <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (points.length - 1)) * plotW;
  };

  const getY = (val: number) => {
    const ratio = (val - yMin) / Math.max(yMax - yMin, 1);
    return padTop + plotH - ratio * plotH;
  };

  const coords = points.map((p, idx) => ({
    x: getX(idx),
    y: getY(p.balance),
    point: p,
    idx
  }));

  const linePath = buildMonotoneCubicPath(coords);
  const baselineY = padTop + plotH;
  const areaPath = coords.length > 0
    ? `${linePath} L ${coords[coords.length - 1].x.toFixed(2)} ${baselineY.toFixed(2)} L ${coords[0].x.toFixed(2)} ${baselineY.toFixed(2)} Z`
    : '';

  const xFontSize = points.length > 40 ? 8.5 : points.length > 26 ? 9.5 : points.length > 18 ? 10.5 : 11.5;

  const hoveredCoord = hoveredIdx !== null && coords[hoveredIdx] ? coords[hoveredIdx] : null;

  return (
    <div className="fixed inset-0 bg-black/40 dark:bg-black/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 z-50 transition-opacity" onClick={onClose}>
      <div
        className="bg-white/95 dark:bg-[#111113]/95 backdrop-blur-2xl border border-gray-200/50 dark:border-white/10 rounded-[2rem] shadow-2xl max-w-6xl w-full max-h-[90vh] flex flex-col relative overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-6 py-5 border-b border-gray-200/50 dark:border-white/5 flex flex-wrap justify-between items-center gap-4 relative z-10 bg-gray-50/50 dark:bg-black/20">
          <div className="flex items-center pl-2 border-l-4 border-teal-500">
            <div className="p-3 bg-teal-500/10 rounded-2xl mr-3.5 hidden sm:block">
              <TrendingUp className="w-6 h-6 text-teal-500" />
            </div>
            <div>
              <h3 className="text-xl sm:text-2xl font-black tracking-tight text-gray-900 dark:text-white">
                Expected Balance Breakdown
              </h3>
              <p className="text-xs font-bold text-gray-400 dark:text-gray-500 mt-0.5">
                Starting Checking Balance: <span className="text-emerald-600 dark:text-emerald-400 font-mono font-bold">{formatCurrency(startingBalance)}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {/* Cashflow Bill Source Filter Toggle */}
            <div className="flex items-center gap-1.5 bg-gray-100 dark:bg-white/5 p-1 rounded-xl border border-gray-200/60 dark:border-white/10">
              <button
                type="button"
                onClick={() => setIncludeAllBillSources(false)}
                className={`px-3 py-1 rounded-lg text-xs font-black transition-all ${
                  !includeAllBillSources
                    ? 'bg-emerald-500 text-white shadow-sm'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-white'
                }`}
              >
                Checking Only
              </button>
              <button
                type="button"
                onClick={() => setIncludeAllBillSources(true)}
                className={`px-3 py-1 rounded-lg text-xs font-black transition-all ${
                  includeAllBillSources
                    ? 'bg-indigo-500 text-white shadow-sm'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-white'
                }`}
              >
                Include CC Bills
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-2.5 bg-gray-100/70 dark:bg-white/5 hover:bg-gray-200 dark:hover:bg-white/10 rounded-2xl transition-colors border border-transparent dark:border-white/5 shadow-sm"
            >
              <X className="w-5 h-5 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-white transition-colors" />
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="p-5 sm:p-6 overflow-y-auto space-y-6 relative z-10">
          {/* 3-Projection View Selector Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-6">
            {(['nextPaycheck', 'friday', 'paycheckAfterNext'] as ProjectionViewKey[]).map((key) => {
              const proj = projections[key];
              const isSelected = activeView === key;
              const cardMeta = {
                nextPaycheck: {
                  icon: TrendingUp,
                  bgIcon: 'bg-teal-500/10',
                  textIcon: 'text-teal-500',
                  textSub: 'text-teal-600/70 dark:text-teal-400/70',
                  glowDot: 'bg-teal-400 shadow-[0_0_8px_rgba(45,212,191,0.9)]',
                },
                friday: {
                  icon: Calendar,
                  bgIcon: 'bg-indigo-500/10',
                  textIcon: 'text-indigo-500',
                  textSub: 'text-indigo-600/70 dark:text-indigo-400/70',
                  glowDot: 'bg-indigo-400 shadow-[0_0_8px_rgba(129,140,248,0.9)]',
                },
                paycheckAfterNext: {
                  icon: Wallet,
                  bgIcon: 'bg-purple-500/10',
                  textIcon: 'text-purple-500',
                  textSub: 'text-purple-600/70 dark:text-purple-400/70',
                  glowDot: 'bg-purple-400 shadow-[0_0_8px_rgba(192,132,252,0.9)]',
                },
              }[key];
              const CardIcon = cardMeta.icon;

              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setActiveView(key);
                    setChartRangeOverride(null);
                    setHoveredIdx(null);
                  }}
                  className={`text-left bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-5 sm:p-6 transition-all duration-300 group cursor-pointer relative overflow-hidden shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] ${
                    isSelected
                      ? 'shadow-lg -translate-y-1 scale-[1.01] bg-white dark:bg-gray-900/80 opacity-100'
                      : 'opacity-70 hover:opacity-100'
                  }`}
                >
                  <div className="flex items-center gap-3 sm:gap-4 min-w-0 mb-4">
                    <div className={`p-3 ${cardMeta.bgIcon} rounded-2xl group-hover:scale-110 transition-transform duration-300 shrink-0`}>
                      <CardIcon className={`w-6 h-6 ${cardMeta.textIcon}`} />
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs sm:text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-wider whitespace-nowrap">
                        {proj.shortTitle}
                      </p>
                      <p className={`text-xs sm:text-sm font-bold ${cardMeta.textSub} whitespace-nowrap`}>
                        {proj.subLabel}
                      </p>
                    </div>
                  </div>
                  <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight ml-14 sm:ml-16">
                    {formatCurrency(proj.expected)}
                  </h3>
                  {isSelected && (
                    <span className={`absolute bottom-5 right-5 sm:bottom-6 sm:right-6 w-2.5 h-2.5 rounded-full ${cardMeta.glowDot}`} />
                  )}
                </button>
              );
            })}
          </div>

          {/* Daily Projected Balance Section */}
          <div className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-5 sm:p-6 shadow-sm space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center pl-2 border-l-4 border-teal-500">
                <h4 className="text-base font-extrabold text-gray-900 dark:text-white tracking-tight flex items-center gap-2 ml-2">
                  <TrendingUp className="w-5 h-5 text-teal-500" />
                  Daily Projected Balance
                  <span className="text-xs text-gray-400 dark:text-gray-500 font-bold ml-1 font-sans">
                    ({points[0]?.shortDateLabel} – {points[points.length - 1]?.shortDateLabel})
                  </span>
                </h4>
              </div>
              {hoveredCoord ? (
                <div className="flex items-center gap-3 text-xs bg-gray-100/80 dark:bg-white/5 border border-gray-200/60 dark:border-white/10 px-3.5 py-1.5 rounded-xl min-h-[32px]">
                  <span className="text-gray-700 dark:text-gray-300 font-bold">{hoveredCoord.point.dateLabel}</span>
                  <span className="text-emerald-600 dark:text-emerald-400 font-mono font-black text-sm">
                    {formatCurrency(hoveredCoord.point.balance)}
                  </span>
                  {hoveredCoord.point.events.length > 0 ? (
                    <span className="text-[11px] text-amber-600 dark:text-amber-300 font-semibold">
                      • {hoveredCoord.point.events.length} {hoveredCoord.point.events.length === 1 ? 'transaction' : 'transactions'}
                    </span>
                  ) : (
                    <span className="text-[11px] text-gray-400 dark:text-gray-500 font-semibold">
                      • No change
                    </span>
                  )}
                </div>
              ) : (
                <div className="flex items-center text-xs text-gray-400 dark:text-gray-500 font-medium px-3 py-1">
                  Hover any day to inspect balance & transactions
                </div>
              )}
            </div>

            <div className="bg-[#080b0a] border border-gray-800/80 dark:border-white/10 rounded-2xl p-4 sm:p-5 shadow-inner relative">
              {hoveredCoord ? (
                <div className="flex items-center gap-3 text-xs bg-white/5 border border-white/10 px-3 py-1 rounded-lg min-h-[30px]">
                  <span className="text-gray-300 font-bold">{hoveredCoord.point.dateLabel}</span>
                  <span className="text-emerald-400 font-mono font-black text-sm">
                    {formatCurrency(hoveredCoord.point.balance)}
                  </span>
                  {hoveredCoord.point.events.length > 0 ? (
                    <span className="text-[11px] text-amber-300 font-semibold">
                      • {hoveredCoord.point.events.length} {hoveredCoord.point.events.length === 1 ? 'transaction' : 'transactions'}
                    </span>
                  ) : (
                    <span className="text-[11px] text-gray-500 font-semibold">
                      • No change
                    </span>
                  )}
                </div>
              ) : (
                <div className="flex items-center text-[11px] text-gray-500 font-medium px-3 py-1 border border-transparent min-h-[30px]">
                  Hover any day to inspect balance & transactions
                </div>
              )}
            </div>

            <div className="relative w-full">
              {/* Starting Balance Badge on Y-Axis */}
              <div
                className="pointer-events-none absolute z-10 flex items-center justify-center bg-[#111614]/95 border border-white/15 px-1.5 py-0.5 rounded-md shadow-md whitespace-nowrap backdrop-blur-md"
                style={{
                  left: '0%',
                  top: `${(getY(yAxisStartVal) / svgHeight) * 100}%`,
                  transform: 'translateY(-50%)'
                }}
              >
                <span className="text-emerald-400 font-mono font-black text-[11px] leading-tight">
                  {Math.round(yAxisStartVal).toLocaleString('en-US')}
                </span>
              </div>

              {/* Floating tooltip over the hovered dot */}
              {hoveredCoord && (
                <div
                  className="pointer-events-none absolute z-20 flex items-center text-xs bg-[#111614]/95 border border-white/15 px-2.5 py-1 rounded-lg shadow-xl whitespace-nowrap backdrop-blur-md transition-[left,top] duration-75"
                  style={{
                    left: `${(hoveredCoord.x / svgWidth) * 100}%`,
                    top: `${(hoveredCoord.y / svgHeight) * 100}%`,
                    transform: `${
                      hoveredCoord.idx <= 1
                        ? 'translate(0%, '
                        : hoveredCoord.idx >= points.length - 2
                        ? 'translate(-100%, '
                        : 'translate(-50%, '
                    }${hoveredCoord.y < padTop + 36 ? '14px)' : 'calc(-100% - 12px))'}`
                  }}
                >
                  <span className="text-emerald-400 font-mono font-black text-sm">
                    {formatCurrency(hoveredCoord.point.balance)}
                  </span>
                </div>
              )}
              <svg
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                className="w-full h-auto block select-none overflow-visible"
                onMouseLeave={() => setHoveredIdx(null)}
              >
                <defs>
                  <linearGradient id="emeraldBalanceAreaGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#115e40" stopOpacity="0.88" />
                    <stop offset="65%" stopColor="#0b3b29" stopOpacity="0.65" />
                    <stop offset="100%" stopColor="#062318" stopOpacity="0.35" />
                  </linearGradient>
                </defs>

                {yTicks.map((tickVal, idx) => {
                  const yPos = getY(tickVal);
                  return (
                    <g key={idx}>
                      <line
                        x1={padLeft}
                        y1={yPos}
                        x2={svgWidth - padRight}
                        y2={yPos}
                        stroke="rgba(255, 255, 255, 0.05)"
                        strokeWidth="1"
                      />
                      <text
                        x={padLeft - 10}
                        y={yPos + 4}
                        textAnchor="end"
                        fill="#71717a"
                        fontSize="11"
                        fontWeight="600"
                        fontFamily="ui-sans-serif, system-ui, sans-serif"
                      >
                        {tickVal.toLocaleString('en-US')}
                      </text>
                    </g>
                  );
                })}

                {areaPath && (
                  <path d={areaPath} fill="url(#emeraldBalanceAreaGrad)" />
                )}

                {linePath && (
                  <path
                    d={linePath}
                    fill="none"
                    stroke="#10b981"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}

                {coords.map(({ x, y, point, idx }) => {
                  const isHovered = hoveredIdx === idx;
                  const hasEvents = point.events.length > 0;
                  return (
                    <g key={idx}>
                      {isHovered && (
                        <line
                          x1={x}
                          y1={padTop}
                          x2={x}
                          y2={baselineY}
                          stroke="rgba(52, 211, 153, 0.4)"
                          strokeWidth="1"
                          strokeDasharray="3 3"
                        />
                      )}
                      {(isHovered || hasEvents) && (
                        <circle
                          cx={x}
                          cy={y}
                          r={isHovered ? 4.5 : 2.5}
                          fill={isHovered ? '#34d399' : '#10b981'}
                          stroke="#080b0a"
                          strokeWidth="1.5"
                        />
                      )}
                    </g>
                  );
                })}

                {coords.map(({ x, point, idx }) => {
                  const isHovered = hoveredIdx === idx;
                  const isFirstOfMonth = point.dayNumber === 1 && idx > 0;
                  const label = isFirstOfMonth
                    ? point.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                    : String(point.dayNumber);
                  return (
                    <text
                      key={idx}
                      x={x}
                      y={svgHeight - 10}
                      textAnchor="middle"
                      fill={isHovered ? '#34d399' : '#71717a'}
                      fontSize={xFontSize}
                      fontWeight={isHovered || point.events.length > 0 ? '700' : '500'}
                      fontFamily="ui-sans-serif, system-ui, sans-serif"
                    >
                      {label}
                    </text>
                  );
                })}

                {coords.map(({ x, idx }) => {
                  const colW = coords.length > 1 ? plotW / (coords.length - 1) : plotW;
                  return (
                    <rect
                      key={idx}
                      x={x - colW / 2}
                      y={padTop}
                      width={colW}
                      height={plotH + padBottom}
                      fill="transparent"
                      className="cursor-pointer"
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onClick={() => setHoveredIdx(idx)}
                    />
                  );
                })}
              </svg>
            </div>

            {/* Range buttons */}
            <div className="mt-3 pt-3 border-t border-gray-100 dark:border-white/5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1.5 bg-gray-100 dark:bg-white/5 p-1 rounded-xl border border-gray-200/60 dark:border-white/10">
                <button
                  type="button"
                  onClick={() => {
                    setChartRangeOverride(null);
                    setHoveredIdx(null);
                  }}
                  title={`Reset chart to selected chip (${currentProjection.shortTitle})`}
                  className={`p-1.5 rounded-lg text-xs font-black transition-all flex items-center justify-center ${
                    chartRangeOverride === null
                      ? 'bg-teal-500 text-white shadow-sm'
                      : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  <RotateCcw className="w-3.5 h-3.5 stroke-[2.5]" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChartRangeOverride(prev => (prev === '30D' ? null : '30D'));
                    setHoveredIdx(null);
                  }}
                  title="Show chart for 30 days from today"
                  className={`px-3 py-1 rounded-lg text-xs font-black tracking-wider transition-all ${
                    chartRangeOverride === '30D'
                      ? 'bg-teal-500 text-white shadow-sm'
                      : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  30D
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChartRangeOverride(prev => (prev === '2M' ? null : '2M'));
                    setHoveredIdx(null);
                  }}
                  title="Show chart through the end of next month"
                  className={`px-3 py-1 rounded-lg text-xs font-black tracking-wider transition-all ${
                    chartRangeOverride === '2M'
                      ? 'bg-teal-500 text-white shadow-sm'
                      : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  2M
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChartRangeOverride(prev => (prev === 'NEXT_MO' ? null : 'NEXT_MO'));
                    setHoveredIdx(null);
                  }}
                  title={`Show just the entire month of ${nextMonthLabel}`}
                  className={`px-3 py-1 rounded-lg text-xs font-black tracking-wider transition-all uppercase ${
                    chartRangeOverride === 'NEXT_MO'
                      ? 'bg-teal-500 text-white shadow-sm'
                      : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                  }`}
                >
                  {nextMonthLabel}
                </button>
              </div>
              {chartRangeOverride && (
                <span className="text-xs text-gray-400 dark:text-gray-500 font-bold ml-1">
                  {chartRangeOverride === '30D'
                    ? 'Next 30 days from today'
                    : chartRangeOverride === '2M'
                    ? 'Through end of next month'
                    : `Entire month of ${nextMonthLabel}`}{' '}
                  (End: <span className="font-mono text-emerald-600 dark:text-emerald-400 font-black">{formatCurrency(points[points.length - 1]?.balance ?? startingBalance)}</span>)
                </span>
              )}
            </div>

            {/* Hovered day event breakdown pill bar */}
            <div className="mt-2.5 pt-2.5 border-t border-gray-100 dark:border-white/5 flex flex-wrap items-center gap-2 min-h-[34px]">
              {hoveredCoord ? (
                <>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-gray-400 dark:text-gray-500">
                    {hoveredCoord.point.shortDateLabel} Activity:
                  </span>
                  {hoveredCoord.point.events.length > 0 ? (
                    hoveredCoord.point.events.map((ev, i) => (
                      <span
                        key={i}
                        className={`text-xs px-2.5 py-0.5 rounded-lg font-bold border ${
                          ev.amount < 0
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30'
                            : 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30'
                        }`}
                      >
                        {ev.name}: {ev.amount < 0 ? '+' : '-'}{formatCurrency(ev.amount)}
                      </span>
                    ))
                  ) : (
                    <span className="text-xs px-2.5 py-0.5 rounded-lg font-bold border bg-gray-100 dark:bg-white/5 text-gray-500 dark:text-gray-400 border-gray-200/50 dark:border-white/10">
                      No change
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-gray-400 dark:text-gray-500">
                    Activity:
                  </span>
                  <span className="text-xs px-2.5 py-0.5 rounded-lg font-medium border border-transparent text-gray-400 dark:text-gray-500">
                    Hover any day on the chart to view transactions
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Scheduled Transactions Section */}
          <div className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-5 sm:p-6 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div className="flex items-center pl-2 border-l-4 border-indigo-500">
                <h4 className="text-base font-extrabold text-gray-900 dark:text-white tracking-tight flex items-center gap-2 ml-2">
                  <FileText className="w-5 h-5 text-indigo-500" />
                  Included Transactions
                  <span className="text-xs font-bold text-gray-400 dark:text-gray-500">({currentProjection.items.length})</span>
                </h4>
              </div>
              <div className="bg-gray-100 dark:bg-white/5 px-3 py-1.5 rounded-xl border border-gray-200/60 dark:border-white/10 flex items-center gap-2">
                <span className="text-[11px] font-black uppercase tracking-wider text-gray-400 dark:text-gray-500">Net Change:</span>
                <span className={`text-sm font-black font-mono ${
                  currentProjection.expected - startingBalance >= 0
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-rose-600 dark:text-rose-400'
                }`}>
                  {currentProjection.expected - startingBalance >= 0 ? '+' : '-'}
                  {formatCurrency(Math.abs(currentProjection.expected - startingBalance))}
                </span>
              </div>
            </div>

            {currentProjection.items.length === 0 ? (
              <p className="text-gray-500 dark:text-gray-400 text-center py-8 font-medium bg-gray-50/50 dark:bg-white/[0.02] rounded-2xl border border-gray-100 dark:border-white/5">
                No scheduled transactions in this window.
              </p>
            ) : (
              <div className="space-y-3">
                {currentProjection.items.map((item, index) => (
                  <div
                    key={index}
                    className="flex flex-col sm:flex-row justify-between sm:items-center bg-gray-50/70 dark:bg-white/[0.03] hover:bg-gray-100/70 dark:hover:bg-white/[0.06] p-4 rounded-2xl border border-gray-100 dark:border-white/5 shadow-sm hover:shadow-md transition-all duration-200"
                  >
                    <div className="flex-1">
                      <div className="flex items-center flex-wrap gap-2">
                        <span
                          className={`text-[10px] px-2.5 py-1 rounded-full font-black uppercase tracking-widest ${
                            item.type === 'Credit Card'
                              ? 'bg-orange-500/10 text-orange-600 dark:text-orange-400'
                              : item.type === 'Bill'
                              ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                              : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {item.type}
                        </span>
                        <span className="font-bold text-gray-900 dark:text-gray-200">{item.name}</span>
                        {item.source && (
                          <span className={`text-[10px] px-2 py-0.5 rounded-md font-bold ${
                            isCheckingBillSource(item.source, bankingAccounts)
                              ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20'
                              : 'bg-gray-500/10 text-gray-500 dark:text-gray-400 border border-gray-500/20'
                          }`}>
                            {item.source}
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-medium text-gray-500 dark:text-gray-400 mt-1.5 pl-1">
                        Due: {item.dueDate}{item.reason ? ` • ${item.reason}` : ''}
                      </div>
                    </div>
                    <div
                      className={`font-mono font-black mt-3 sm:mt-0 text-right text-lg ${
                        item.amount < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {item.amount < 0 ? '+' : '-'}{formatCurrency(item.amount)}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="p-4 border-t border-gray-200/50 dark:border-white/5 bg-gray-50/50 dark:bg-black/20 rounded-b-[2rem] relative z-10">
          <p className="text-[10px] text-gray-400 dark:text-gray-500 text-center uppercase tracking-widest font-black">
            Data summary as of {new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}
          </p>
        </div>
      </div>
    </div>
  );
};

const Dashboard = () => {
  const [greeting, setGreeting] = useState('');
  const [creditCards, setCreditCards] = useState<CreditCard[]>([]);
  const [bills, setBills] = useState<Bill[]>([]);
  const [income, setIncome] = useState<Income[]>([]);
  const [investments, setInvestments] = useState<Investment[]>([]);
  const [bankingAccounts, setBankingAccounts] = useState<BankingSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [darkMode, setDarkMode] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [isCardDetailsOpen, setIsCardDetailsOpen] = useState(true);
  const [isBillDetailsOpen, setIsBillDetailsOpen] = useState(true);
  const [checkingBalance, setCheckingBalance] = useState(0);
  const [bankAccountLabel, setBankAccountLabel] = useState('Primary Checking');
  const [showExpectedBalanceDetails, setShowExpectedBalanceDetails] = useState(false);
  const [activeProjectionView, setActiveProjectionView] = useState<ProjectionViewKey>('paycheckAfterNext');
  const [includeAllBillSources, setIncludeAllBillSources] = useState(false);
  const [showRemainingDueDetails, setShowRemainingDueDetails] = useState(false);
  const [showDueThisWeekDetails, setShowDueThisWeekDetails] = useState(false);
  const [showRemainingBillsDetails, setShowRemainingBillsDetails] = useState(false);
  const [showBillsDueWeekDetails, setShowBillsDueWeekDetails] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [paymentRecords, setPaymentRecords] = useState<PaymentRecord[]>([]);
  const [paymentRecordsAvailable, setPaymentRecordsAvailable] = useState(false);
  const [bankingBalanceMode, setBankingBalanceMode] = useState<'available' | 'current'>('available');
  const [incomeSchedule, setIncomeSchedule] = useState<IncomeScheduleConfig>(() => getDefaultIncomeScheduleFromEnv());

  const formatLastUpdated = (timestamp: string) => {
    const date = new Date(timestamp);
    const now = new Date();

    const estOptions: Intl.DateTimeFormatOptions = { timeZone: 'America/New_York' };
    const estDateStr = date.toLocaleDateString('en-US', estOptions);
    const estNowStr = now.toLocaleDateString('en-US', estOptions);

    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const estYesterdayStr = yesterday.toLocaleDateString('en-US', estOptions);

    const timeStr = date.toLocaleTimeString('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    });

    if (estDateStr === estNowStr) {
      return `Today at ${timeStr}`;
    } else if (estDateStr === estYesterdayStr) {
      return `Yesterday at ${timeStr}`;
    } else {
      const fullDate = date.toLocaleDateString('en-US', {
        timeZone: 'America/New_York',
        month: 'long',
        day: 'numeric',
        year: 'numeric'
      });
      return `${fullDate} at ${timeStr}`;
    }
  };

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

  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [darkMode]);

  const handleLogin = async (e: FormEvent) => {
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

  // Idle timeout: Auto-logout after 15 minutes of inactivity (OWASP security recommendation)
  const handleIdleLogout = useCallback(async () => {
    console.log('Session expired due to inactivity');
    await supabase.auth.signOut();
    setIsAuthenticated(false);
    setLoginError('Session expired due to inactivity. Please log in again.');
  }, []);

  useIdleTimeout({
    timeout: 15 * 60 * 1000,
    onIdle: handleIdleLogout,
    enabled: isAuthenticated,
  });

  const hardcodedCreditData: CreditCard[] = [
    { issuer: 'Chase', name: 'Sapphire Preferred', currentBalance: 840.00, paymentDue: 840.00, paid: false, dueDate: '01/15/2026', creditLimit: 15000 },
    { issuer: 'American Express', name: 'Gold Card', currentBalance: 420.50, paymentDue: 420.50, paid: true, dueDate: '01/10/2026', creditLimit: 20000 },
    { issuer: 'Capital One', name: 'Venture X', currentBalance: 0, paymentDue: 0, paid: true, dueDate: '01/22/2026', creditLimit: 18000 },
    { issuer: 'Citi', name: 'Double Cash', currentBalance: 215.00, paymentDue: 215.00, paid: false, dueDate: '01/28/2026', creditLimit: 10000 }
  ];

  const hardcodedBillsData: Bill[] = [
    { bill: 'Housing', name: 'Primary Mortgage', frequency: 'Monthly', amount: 2200.00, paid: true, dueDate: '01/01/2026', source: 'Checking' },
    { bill: 'Utilities', name: 'Electric & Power', frequency: 'Monthly', amount: 165.00, paid: false, dueDate: '01/15/2026', source: 'Checking' },
    { bill: 'Internet', name: 'Fiber Gigabit', frequency: 'Monthly', amount: 79.99, paid: true, dueDate: '01/18/2026', source: 'Sapphire' },
    { bill: 'Mobile', name: 'Wireless Plan', frequency: 'Monthly', amount: 85.00, paid: false, dueDate: '01/22/2026', source: 'Amex Gold' },
    { bill: 'Insurance', name: 'Auto Policy', frequency: 'Monthly', amount: 145.00, paid: false, dueDate: '01/25/2026', source: 'Checking' }
  ];

  useEffect(() => {
    const updateGreeting = () => {
      const estTime = new Date().toLocaleString("en-US", { timeZone: "America/New_York" });
      const hour = new Date(estTime).getHours();

      if (hour < 12) {
        setGreeting('Good morning');
      } else if (hour < 18) {
        setGreeting('Good afternoon');
      } else {
        setGreeting('Good evening');
      }
    };

    updateGreeting();
    const interval = setInterval(updateGreeting, 60000);

    document.title = 'Financial Telemetry Dashboard';

    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    const fetchData = async (silent = false) => {
      if (!isAuthenticated) return;
      if (!silent) setLoading(true);

      const parseDate = (dateStr: string | null) => {
        if (!dateStr) return '';
        const [year, month, day] = dateStr.split('-');
        return `${month}/${day}/${year}`;
      };

      try {
        const sixMonthsAgoPrefix = getMonthOffsetPrefix(getCurrentMonthPrefix(), -6);
        const [{ data: cardsData, error: cardsError }, paymentRecordsRes, syncConfigRes, incomeScheduleRes] = await Promise.all([
          supabase
            .from('credit_cards')
            .select('*')
            .order('sort_order', { ascending: true }),
          fetchPaymentRecordsSafe(supabase, sixMonthsAgoPrefix),
          loadPlaidSyncConfig(supabase).catch(() => null),
          loadIncomeScheduleConfig(supabase).catch(() => null),
        ]);

        if (cardsError) throw cardsError;

        setPaymentRecords(paymentRecordsRes.records);
        setPaymentRecordsAvailable(paymentRecordsRes.available);
        if (syncConfigRes?.config?.bankingBalanceMode) {
          setBankingBalanceMode(syncConfigRes.config.bankingBalanceMode);
        }

        if (cardsData) {
          const formattedCards: CreditCard[] = cardsData.map(card => ({
            id: card.id,
            issuer: card.issuer,
            name: card.name,
            currentBalance: Number(card.current_balance),
            creditLimit: Number(card.credit_limit),
            paymentDue: Number(card.payment_due),
            dueDate: parseDate(card.due_date),
            dueDateIso: card.due_date || null,
            lastStatementIssueDate: card.last_statement_issue_date || null,
            paid: card.paid
          }));
          setCreditCards(formattedCards);
        } else {
          setCreditCards(hardcodedCreditData);
        }

        const { data: billsData, error: billsError } = await supabase
          .from('bills')
          .select('*')
          .order('sort_order', { ascending: true });

        if (billsError) throw billsError;

        if (billsData) {
          const formattedBills: Bill[] = billsData.map(bill => ({
            id: bill.id,
            bill: bill.category,
            name: bill.name,
            frequency: bill.frequency,
            amount: Number(bill.amount),
            paid: bill.paid,
            dueDate: parseDate(bill.due_date),
            dueDateIso: bill.due_date || null,
            source: bill.source
          }));
          setBills(formattedBills);
        } else {
          setBills(hardcodedBillsData);
        }

        const { data: incomeData } = await supabase
          .from('income')
          .select('*');

        if (incomeData) {
          setIncome(incomeData);
        }

        if (incomeScheduleRes) {
          const hasLegacySSRow = Boolean(
            incomeData?.some((i: any) => String(i.name || '').toLowerCase().includes('social security') && Number(i.amount) > 0)
          );
          if (
            !incomeScheduleRes.hasSavedConfig &&
            !import.meta.env.VITE_SOCIAL_SECURITY_SCHEDULE &&
            hasLegacySSRow
          ) {
            setIncomeSchedule({
              ...incomeScheduleRes.config,
              socialSecuritySchedule: 'fourth_wednesday',
            });
          } else {
            setIncomeSchedule(incomeScheduleRes.config);
          }
        }

        // Fetch Banking accounts ordered by sort_order, choosing primary checking account
        const { data: bankingData, error: bankingError } = await supabase
          .from('banking')
          .select('id, balance, bank, name')
          .order('sort_order', { ascending: true });

        if (!bankingError && bankingData && bankingData.length > 0) {
          setBankingAccounts(bankingData);
          const primaryChecking =
            bankingData.find((b: BankingSummary) => /checking/i.test(b.name || '')) ||
            bankingData[0];
          setCheckingBalance(Number(primaryChecking.balance));
          setBankAccountLabel(
            [primaryChecking.bank, primaryChecking.name].filter(Boolean).join(' ') || 'Primary Checking'
          );
        }

        const { data: metadataData } = await supabase
          .from('dashboard_metadata')
          .select('updated_at')
          .eq('key', 'last_updated')
          .maybeSingle();

        if (metadataData) {
          setLastUpdated(metadataData.updated_at);
        }

        const { data: investmentsData, error: investmentsError } = await supabase
          .from('investments')
          .select('*')
          .order('sort_order', { ascending: true });

        if (!investmentsError && investmentsData) {
          setInvestments(investmentsData);
        }

      } catch (err) {
        console.error('Error fetching from Supabase:', err);
        setCreditCards(hardcodedCreditData);
        setBills(hardcodedBillsData);
      } finally {
        if (!silent) setLoading(false);
      }
    };

    fetchData();

    // Run scheduled daily auto-sync check when Dashboard is open
    const checkAutoSyncOnDashboard = async () => {
      if (!isAuthenticated) return;
      try {
        const { config } = await loadPlaidSyncConfig(supabase);
        if (!config.autoSyncBills && !config.autoSyncBalances) return;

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
        const targetHHMM = config.syncTime || '07:00';

        if (config.lastAutoRunDate !== todayET && currentHHMM >= targetHHMM) {
          await runScheduledPlaidSync({ ...config, lastAutoRunDate: todayET }, supabase);
          await fetchData(true);
        }
      } catch (err) {
        console.error('Dashboard scheduled auto-sync check error:', err);
      }
    };

    checkAutoSyncOnDashboard();
    const syncTimer = setInterval(checkAutoSyncOnDashboard, 60 * 1000);
    return () => clearInterval(syncTimer);
  }, [isAuthenticated]);

  const todayETStr = toETDateString(new Date());
  const currentMonthPrefix = getCurrentMonthPrefix(todayETStr);
  const currentMonthShort = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short' });

  const totalBalance = creditCards.reduce((sum, card) => sum + card.currentBalance, 0);
  const totalCreditLimit = creditCards.reduce((sum, card) => sum + card.creditLimit, 0);
  const creditUtilization = totalCreditLimit > 0 ? (totalBalance / totalCreditLimit) * 100 : 0;

  const isCardDueCurrentMonth = (card: CreditCard) => {
    const dueMonth = card.dueDateIso ? card.dueDateIso.slice(0, 7) : getMonthPrefix(card.dueDate);
    if (dueMonth && dueMonth > currentMonthPrefix) return false;
    return !isCyclePaidForChecklist('card', card, dueMonth || currentMonthPrefix, paymentRecords, paymentRecordsAvailable);
  };

  const remainingDueMonth = creditCards.reduce((sum, card) => {
    return sum + (isCardDueCurrentMonth(card) ? card.paymentDue : 0);
  }, 0);

  const remainingDueMonthList = creditCards
    .filter(card => card.paymentDue > 0 && isCardDueCurrentMonth(card))
    .map(card => ({
      type: 'Credit Card',
      name: `${card.issuer} ${card.name}`,
      amount: card.paymentDue,
      dueDate: card.dueDate,
      reason: 'Unpaid current month'
    }));

  const getEndOfWeekFriday = () => {
    const now = new Date();
    const estNow = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
    const dayOfWeek = estNow.getDay();
    const daysUntilFriday = dayOfWeek <= 5 ? 5 - dayOfWeek : 7 - dayOfWeek + 5;
    const friday = new Date(estNow);
    friday.setDate(estNow.getDate() + daysUntilFriday);
    friday.setHours(23, 59, 59, 999);
    return friday;
  };

  const fridayDate = getEndOfWeekFriday().toLocaleDateString('en-US');
  const currentMonthLong = new Date().toLocaleDateString('en-US', { month: 'long' });

  const isDueThisWeek = (dueDateString: string, paid: boolean) => {
    if (paid || !dueDateString) return false;
    const dueDate = new Date(dueDateString);
    const endOfWeek = getEndOfWeekFriday();
    return dueDate <= endOfWeek;
  };

  const calculateResultDueWeek = () => {
    let sum = 0;
    const list: BreakdownItem[] = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const endOfWeek = getEndOfWeekFriday();

    creditCards.forEach(card => {
      if (card.paymentDue > 0 && card.dueDate) {
        try {
          const dueDate = new Date(card.dueDate);
          const dueMonth = card.dueDateIso ? card.dueDateIso.slice(0, 7) : getMonthPrefix(card.dueDate);
          const isCyclePaid = dueMonth
            ? isCyclePaidForCashFlow('card', card, dueMonth, paymentRecords, paymentRecordsAvailable, bankingBalanceMode)
            : card.paid;

          if (!isCyclePaid && dueDate <= endOfWeek) {
            sum += card.paymentDue;
            list.push({
              type: 'Credit Card',
              name: `${card.issuer} ${card.name}`,
              amount: card.paymentDue,
              dueDate: card.dueDate,
              reason: '',
              sortDate: dueDate
            });
          }

          const nextMonthDate = new Date(dueDate);
          nextMonthDate.setMonth(nextMonthDate.getMonth() + 1);
          const nextMonthPrefix = dateToISO(nextMonthDate).slice(0, 7);
          const isNextPaid = isCyclePaidForCashFlow('card', card, nextMonthPrefix, paymentRecords, paymentRecordsAvailable, bankingBalanceMode);

          if (!isNextPaid && nextMonthDate >= today && nextMonthDate <= endOfWeek) {
            sum += card.paymentDue;
            list.push({
              type: 'Credit Card',
              name: `${card.issuer} ${card.name}`,
              amount: card.paymentDue,
              dueDate: nextMonthDate.toLocaleDateString(),
              reason: '',
              sortDate: nextMonthDate
            });
          }
        } catch (e) { console.error(e); }
      }
    });

    list.sort((a, b) => (a.sortDate && b.sortDate) ? a.sortDate.getTime() - b.sortDate.getTime() : 0);

    return { sum, list };
  };

  const { sum: remainingDueWeek, list: remainingDueWeekList } = calculateResultDueWeek();

  const totalBillsAmount = bills.reduce((sum, bill) => {
    let amountToAdd = 0;
    const frequency = bill.frequency.toLowerCase();

    if (frequency === 'monthly') {
      amountToAdd = bill.amount;
    } else if (frequency === 'yearly') {
      amountToAdd = bill.amount / 12;
    } else if (frequency === 'weekly') {
      amountToAdd = bill.amount * 4;
    } else {
      amountToAdd = bill.amount;
    }

    return sum + amountToAdd;
  }, 0);

  const isMonthlyBillUnpaidThisMonth = (bill: Bill) =>
    bill.frequency === 'Monthly' &&
    !isCyclePaidForChecklist('bill', bill, currentMonthPrefix, paymentRecords, paymentRecordsAvailable);

  const remainingBills = bills.reduce((sum, bill) => {
    return sum + (isMonthlyBillUnpaidThisMonth(bill) ? bill.amount : 0);
  }, 0);

  const remainingBillsList = bills
    .filter(bill => bill.amount > 0 && isMonthlyBillUnpaidThisMonth(bill))
    .map(bill => ({
      type: 'Bill',
      name: `${bill.bill} - ${bill.name}`,
      amount: bill.amount,
      dueDate: bill.dueDate,
      reason: 'Unpaid Monthly bill'
    }));

  const calculateBillsDueWeek = () => {
    let sum = 0;
    const list: BreakdownItem[] = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const endOfWeek = getEndOfWeekFriday();

    bills.forEach(bill => {
      if (bill.amount > 0 && bill.dueDate) {
        try {
          const dueDate = new Date(bill.dueDate);
          const billMonth = bill.dueDateIso ? bill.dueDateIso.slice(0, 7) : (getMonthPrefix(bill.dueDate) || currentMonthPrefix);
          const isBillPaid = isCyclePaidForCashFlow('bill', bill, billMonth, paymentRecords, paymentRecordsAvailable, bankingBalanceMode);

          if (!isBillPaid && dueDate <= endOfWeek) {
            sum += bill.amount;
            list.push({
              type: 'Bill',
              name: `${bill.bill} - ${bill.name}`,
              amount: bill.amount,
              dueDate: bill.dueDate,
              reason: '',
              sortDate: dueDate
            });
          }

          if (bill.frequency === 'Monthly') {
            const nextMonthDate = new Date(dueDate);
            nextMonthDate.setMonth(nextMonthDate.getMonth() + 1);
            const nextMonthPrefix = dateToISO(nextMonthDate).slice(0, 7);
            const isNextBillPaid = isCyclePaidForCashFlow('bill', bill, nextMonthPrefix, paymentRecords, paymentRecordsAvailable, bankingBalanceMode);

            if (!isNextBillPaid && nextMonthDate >= today && nextMonthDate <= endOfWeek) {
              sum += bill.amount;
              list.push({
                type: 'Bill',
                name: `${bill.bill} - ${bill.name}`,
                amount: bill.amount,
                dueDate: nextMonthDate.toLocaleDateString(),
                reason: '',
                sortDate: nextMonthDate
              });
            }
          }
        } catch (e) { console.error(e); }
      }
    });

    list.sort((a, b) => (a.sortDate && b.sortDate) ? a.sortDate.getTime() - b.sortDate.getTime() : 0);

    return { sum, list };
  };

  const { sum: billsDueWeek, list: billsDueWeekList } = calculateBillsDueWeek();

  const getNextPaycheckDate = () => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return getNextScheduledPaycheckDate(today, incomeSchedule);
  };

  const buildDailyBalanceSeries = (
    startDate: Date,
    endDate: Date,
    startingBal: number,
    items: BreakdownItem[]
  ): DailyBalancePoint[] => {
    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);
    const end = new Date(endDate);
    end.setHours(0, 0, 0, 0);

    const eventsByDayKey = new Map<string, BreakdownItem[]>();
    const toDayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

    items.forEach(item => {
      const rawDate = item.sortDate ? new Date(item.sortDate) : new Date(item.dueDate);
      rawDate.setHours(0, 0, 0, 0);
      const effectiveDate = rawDate < start ? start : rawDate > end ? end : rawDate;
      const key = toDayKey(effectiveDate);
      const existing = eventsByDayKey.get(key) || [];
      existing.push(item);
      eventsByDayKey.set(key, existing);
    });

    const points: DailyBalancePoint[] = [];
    let runningBalance = startingBal;
    const cursor = new Date(start);

    while (cursor <= end) {
      const key = toDayKey(cursor);
      const dayEvents = eventsByDayKey.get(key) || [];
      dayEvents.forEach(ev => {
        runningBalance -= ev.amount;
      });

      points.push({
        date: new Date(cursor),
        dayNumber: cursor.getDate(),
        dateLabel: cursor.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
        shortDateLabel: cursor.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        balance: runningBalance,
        events: dayEvents
      });

      cursor.setDate(cursor.getDate() + 1);
    }

    return points;
  };

  const calculateProjectionWindow = (
    cutoffDate: Date,
    includePaycheckDeposits: boolean,
    chartEndDate?: Date
  ) => {
    const cutoff = new Date(cutoffDate);
    cutoff.setHours(0, 0, 0, 0);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let expected = checkingBalance;
    const includedPayments: BreakdownItem[] = [];

    if (includePaycheckDeposits) {
      const paycheckInc = income.find(i => i.name.toLowerCase().includes('paycheck'));
      if (paycheckInc && Number(paycheckInc.amount) > 0) {
        const payDates = getPaycheckDatesInRange(today, cutoff, incomeSchedule);
        payDates.forEach(payDateCopy => {
          expected += Number(paycheckInc.amount);
          includedPayments.push({
            type: 'Deposit',
            name: paycheckInc.name || 'Paycheck',
            amount: -Number(paycheckInc.amount),
            dueDate: payDateCopy.toLocaleDateString(),
            reason: getPaycheckFrequencyLabel(incomeSchedule.paycheckFrequency),
            sortDate: payDateCopy
          });
        });
      }
    }

    const monthDiff =
      (cutoff.getFullYear() - today.getFullYear()) * 12 + (cutoff.getMonth() - today.getMonth());

    creditCards.forEach(card => {
      if (!card.dueDate) return;

      try {
        const dueDate = new Date(card.dueDate);
        dueDate.setHours(0, 0, 0, 0);

        const cardDisplayName = card.name.toLowerCase().startsWith(card.issuer.toLowerCase())
          ? card.name
          : `${card.issuer} ${card.name}`;

        const dueMonth = card.dueDateIso ? card.dueDateIso.slice(0, 7) : getMonthPrefix(card.dueDate);
        const isCashLeft = dueMonth
          ? isCyclePaidForCashFlow('card', card, dueMonth, paymentRecords, paymentRecordsAvailable, bankingBalanceMode)
          : card.paid;

        const hasPaymentDue = card.paymentDue > 0;
        const isUpcoming = dueDate >= today;
        const isProxy = !hasPaymentDue && !isCashLeft && isUpcoming && card.currentBalance > 0;
        const effectiveAmount = hasPaymentDue ? card.paymentDue : (isProxy ? card.currentBalance : 0);

        const shouldIncludeCurrent = !isCashLeft && effectiveAmount > 0;

        if (shouldIncludeCurrent && dueDate < cutoff) {
          expected -= effectiveAmount;
          includedPayments.push({
            type: 'Credit Card',
            name: isProxy ? `${cardDisplayName} (Est)` : cardDisplayName,
            amount: effectiveAmount,
            dueDate: card.dueDate,
            reason: isProxy ? 'Estimated bill (current balance proxy)' : '',
            sortDate: dueDate
          });
        }

        const trailingEst =
          effectiveAmount === 0 && card.currentBalance === 0
            ? getTrailingCardEstimate(card.id, paymentRecords)
            : null;
        const recurringAmount =
          effectiveAmount > 0
            ? effectiveAmount
            : card.currentBalance > 0
              ? card.currentBalance
              : (trailingEst || 0);
        const isFutureEstimate = effectiveAmount === 0 && recurringAmount > 0;

        if (recurringAmount > 0) {
          for (let m = 1; m <= monthDiff; m++) {
            const futureMonthDate = new Date(dueDate);
            futureMonthDate.setMonth(futureMonthDate.getMonth() + m);
            const futureMonth = dateToISO(futureMonthDate).slice(0, 7);
            const isFutureCashLeft = isCyclePaidForCashFlow(
              'card',
              card,
              futureMonth,
              paymentRecords,
              paymentRecordsAvailable,
              bankingBalanceMode
            );

            if (!isFutureCashLeft && futureMonthDate >= today && futureMonthDate < cutoff) {
              expected -= recurringAmount;
              includedPayments.push({
                type: 'Credit Card',
                name: isFutureEstimate ? `${cardDisplayName} (Est)` : cardDisplayName,
                amount: recurringAmount,
                dueDate: futureMonthDate.toLocaleDateString(),
                reason: isFutureEstimate
                  ? (card.currentBalance > 0 ? 'Estimated bill (current balance proxy)' : 'Estimated from payment history')
                  : '',
                sortDate: futureMonthDate
              });
            }
          }
        }
      } catch (e) {
        console.error('Error parsing date', card.dueDate);
      }
    });

    // Subtract bills (only primary checking-paid bills by default, or all bills when toggled)
    bills.forEach(bill => {
      const isCheckingPaid = isCheckingBillSource(bill.source, bankingAccounts);
      if (!includeAllBillSources && !isCheckingPaid) {
        return;
      }

      if (bill.amount > 0 && bill.dueDate) {
        try {
          const dueDate = new Date(bill.dueDate);
          dueDate.setHours(0, 0, 0, 0);
          const billCycleMonth = bill.dueDateIso
            ? bill.dueDateIso.slice(0, 7)
            : (getMonthPrefix(bill.dueDate) || currentMonthPrefix);
          const isBillCashLeft = isCyclePaidForCashFlow(
            'bill',
            bill,
            billCycleMonth,
            paymentRecords,
            paymentRecordsAvailable,
            bankingBalanceMode
          );

          if (!isBillCashLeft && dueDate < cutoff) {
            expected -= bill.amount;
            includedPayments.push({
              type: 'Bill',
              name: `${bill.bill} - ${bill.name}`,
              amount: bill.amount,
              dueDate: bill.dueDate,
              reason: '',
              source: bill.source,
              sortDate: dueDate
            });
          }

          if (bill.frequency === 'Monthly') {
            for (let m = 1; m <= monthDiff; m++) {
              const futureMonthDate = new Date(dueDate);
              futureMonthDate.setMonth(futureMonthDate.getMonth() + m);
              const futureMonth = dateToISO(futureMonthDate).slice(0, 7);
              const isFutureBillCashLeft = isCyclePaidForCashFlow(
                'bill',
                bill,
                futureMonth,
                paymentRecords,
                paymentRecordsAvailable,
                bankingBalanceMode
              );

              if (!isFutureBillCashLeft && futureMonthDate >= today && futureMonthDate < cutoff) {
                expected -= bill.amount;
                includedPayments.push({
                  type: 'Bill',
                  name: `${bill.bill} - ${bill.name}`,
                  amount: bill.amount,
                  dueDate: futureMonthDate.toLocaleDateString(),
                  reason: '',
                  source: bill.source,
                  sortDate: futureMonthDate
                });
              }
            }
          }
        } catch (e) {
          console.error('Error parsing date', bill.dueDate);
        }
      }
    });

    // Social Security Deposit Logic (configurable SSA schedule; default 'none')
    const ssIncome = income.find(i => i.name.toLowerCase().includes('social security'));
    const ssAmount = ssIncome ? Number(ssIncome.amount) : 0;
    if (ssAmount > 0 && incomeSchedule.socialSecuritySchedule !== 'none') {
      const ssDates = getSocialSecurityDatesInRange(today, cutoff, incomeSchedule);
      ssDates.forEach(depositDate => {
        expected += ssAmount;
        includedPayments.push({
          type: 'Deposit',
          name: 'Social Security',
          amount: -ssAmount,
          dueDate: depositDate.toLocaleDateString(),
          reason: '',
          sortDate: depositDate
        });
      });
    }

    includedPayments.sort((a, b) => (a.sortDate?.getTime() || 0) - (b.sortDate?.getTime() || 0));

    const seriesEnd = chartEndDate ? new Date(chartEndDate) : cutoff;
    const dailyPoints = buildDailyBalanceSeries(today, seriesEnd, checkingBalance, includedPayments);

    return { expected, includedPayments, dailyPoints };
  };

  const nextPaycheckObj = getNextPaycheckDate();

  const calculateExpectedBalance = () => {
    if (nextPaycheckObj) {
      return calculateProjectionWindow(nextPaycheckObj, false);
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const endOfMonthCutoff = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const minHorizonCutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 15);
    const fallbackCutoff = endOfMonthCutoff > minHorizonCutoff ? endOfMonthCutoff : minHorizonCutoff;
    return calculateProjectionWindow(fallbackCutoff, false);
  };

  const { expected: expectedBalance } = calculateExpectedBalance();
  const nextPaycheckDate = nextPaycheckObj
    ? nextPaycheckObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : 'Not Scheduled';

  const getThisFriday = () => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dayOfWeek = today.getDay();
    const daysUntilFriday = dayOfWeek <= 5 ? (5 - dayOfWeek) : (7 - dayOfWeek + 5);
    const daysToAdd = daysUntilFriday === 0 ? 7 : daysUntilFriday;
    const thisFriday = new Date(today);
    thisFriday.setDate(today.getDate() + daysToAdd);
    return thisFriday;
  };

  const getNextFriday = () => {
    const nextFriday = new Date(getThisFriday());
    nextFriday.setDate(nextFriday.getDate() + 7);
    return nextFriday;
  };

  const getFridayAfterNext = () => {
    const fridayAfterNext = new Date(getThisFriday());
    fridayAfterNext.setDate(fridayAfterNext.getDate() + 14);
    return fridayAfterNext;
  };

  const thisFridayDate = getThisFriday().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const nextFridayDate = getNextFriday().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const fridayAfterNextDate = getFridayAfterNext().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  const {
    expected: expectedBeforeThisFriday,
    includedPayments: beforeThisFridayDetails,
    dailyPoints: beforeThisFridayDailyPoints
  } = calculateProjectionWindow(getThisFriday(), true);

  const {
    expected: expectedBalanceFriday,
    includedPayments: fridayBalanceDetails,
    dailyPoints: fridayDailyPoints
  } = calculateProjectionWindow(getNextFriday(), true);

  const {
    expected: expectedBalanceNextPaycheck,
    includedPayments: nextPaycheckBalanceDetails,
    dailyPoints: nextPaycheckDailyPoints
  } = calculateProjectionWindow(getFridayAfterNext(), true);

  const nowForMonths = new Date();
  nowForMonths.setHours(0, 0, 0, 0);
  const thirtyDaysEnd = new Date(nowForMonths);
  thirtyDaysEnd.setDate(thirtyDaysEnd.getDate() + 30);
  const thirtyDaysCutoff = new Date(thirtyDaysEnd);
  thirtyDaysCutoff.setDate(thirtyDaysCutoff.getDate() + 1);

  const startOfNextMonth = new Date(nowForMonths.getFullYear(), nowForMonths.getMonth() + 1, 1);
  const endOfNextMonth = new Date(nowForMonths.getFullYear(), nowForMonths.getMonth() + 2, 0);
  const startOfMonthAfterNext = new Date(nowForMonths.getFullYear(), nowForMonths.getMonth() + 2, 1);
  const nextMonthLabel = startOfNextMonth.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();

  const { dailyPoints: oneMonthDailyPoints } = calculateProjectionWindow(thirtyDaysCutoff, true, thirtyDaysEnd);
  const { dailyPoints: twoMonthDailyPoints } = calculateProjectionWindow(startOfMonthAfterNext, true, endOfNextMonth);
  const nextMonthOnlyDailyPoints = twoMonthDailyPoints.filter(
    p => p.date >= startOfNextMonth && p.date <= endOfNextMonth
  );

  const projectionViews: Record<ProjectionViewKey, ProjectionViewData> = {
    nextPaycheck: {
      key: 'nextPaycheck',
      title: `Before Friday (${thisFridayDate})`,
      shortTitle: 'Before Friday',
      subLabel: `${thisFridayDate}`,
      expected: expectedBeforeThisFriday,
      items: beforeThisFridayDetails,
      dailyPoints: beforeThisFridayDailyPoints
    },
    friday: {
      key: 'friday',
      title: `Before Next Friday (${nextFridayDate})`,
      shortTitle: 'Before Next Friday',
      subLabel: `${nextFridayDate}`,
      expected: expectedBalanceFriday,
      items: fridayBalanceDetails,
      dailyPoints: fridayDailyPoints
    },
    paycheckAfterNext: {
      key: 'paycheckAfterNext',
      title: `Before Friday After Next (${fridayAfterNextDate})`,
      shortTitle: 'Before Friday After Next',
      subLabel: `${fridayAfterNextDate}`,
      expected: expectedBalanceNextPaycheck,
      items: nextPaycheckBalanceDetails,
      dailyPoints: nextPaycheckDailyPoints
    }
  };

  const paycheckIncome = income.find(i => i.name.toLowerCase().includes('paycheck'));
  const paycheckAmount = paycheckIncome ? paycheckIncome.amount : 0;

  if (isAuthLoading) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center p-4 transition-colors">
        <Loader2 className="w-10 h-10 text-indigo-600 animate-spin" />
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4 transition-colors relative overflow-hidden bg-gray-50 dark:bg-[#08080a]">
        <div className="absolute top-[-20%] left-[-10%] w-[50%] h-[50%] rounded-full bg-indigo-500/20 dark:bg-indigo-600/20 blur-[120px] animate-pulse pointer-events-none duration-1000" />
        <div className="absolute bottom-[-20%] right-[-10%] w-[50%] h-[50%] rounded-full bg-teal-500/20 dark:bg-teal-700/20 blur-[120px] animate-pulse pointer-events-none duration-1000" style={{ animationDelay: '2s' }} />

        <button
          onClick={() => setDarkMode(!darkMode)}
          className="absolute top-6 right-6 z-10 group p-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-white dark:hover:bg-white/10 transition-all duration-300"
        >
          {darkMode ? <Sun className="w-5 h-5 text-yellow-500 group-hover:rotate-90 transition-transform duration-500" /> : <Moon className="w-5 h-5 text-gray-700 group-hover:-rotate-12 transition-transform duration-300" />}
        </button>

        <div className="bg-white/80 dark:bg-[#111113]/80 backdrop-blur-2xl border border-gray-200/50 dark:border-white/5 rounded-[2rem] shadow-2xl p-8 sm:p-12 w-full max-w-[440px] relative z-10">
          <div className="text-center mb-10">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 mb-6 shadow-lg shadow-indigo-500/30">
              <Lock className="w-8 h-8 text-white" />
            </div>
            <h1 className="text-3xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-gray-900 to-gray-600 dark:from-white dark:to-gray-400 tracking-tight mb-2">Access Control</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400 font-medium">Verify your identity to proceed</p>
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
                  placeholder="name@domain.com"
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
                    Authenticating
                  </>
                ) : 'Secure Sign In'}
              </span>
              <div className="absolute inset-0 h-full w-full bg-gradient-to-br from-indigo-500 to-purple-500 opacity-0 group-hover:opacity-100 transition-opacity duration-300 z-0" />
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center">
        <div className="text-center">
          <RefreshCw className="w-12 h-12 text-indigo-600 animate-spin mx-auto mb-4" />
          <div className="text-xl text-gray-600 mb-2">Loading dashboard...</div>
          <div className="text-sm text-gray-500">Fetching data</div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#fafafa] dark:bg-[#060608] p-4 sm:p-8 transition-colors relative overflow-hidden">
      <div className="absolute top-[-10%] left-1/2 -translate-x-1/2 w-[80%] h-[400px] bg-indigo-500/10 dark:bg-indigo-600/10 blur-[120px] pointer-events-none rounded-full" />
      <div className="max-w-7xl mx-auto relative z-10">
        <div className="mb-12 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-6">
          <div className="space-y-1">
            <h1 className="text-3xl sm:text-5xl font-extrabold tracking-tight text-gray-900 dark:text-white">
              {greeting}, <span className="bg-clip-text text-transparent bg-gradient-to-r from-indigo-500 to-purple-600">{import.meta.env.VITE_USER_NAME || 'Dashboard'}</span>
            </h1>
            <div className="flex items-center gap-3 mt-2">
              {lastUpdated && (
                <div className="flex items-center gap-2 bg-white/50 dark:bg-white/5 backdrop-blur-md px-3 py-1.5 rounded-full border border-gray-200/50 dark:border-white/10 shadow-sm">
                  <span className={`w-2 h-2 rounded-full ${formatLastUpdated(lastUpdated).startsWith('Today')
                    ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)] animate-pulse'
                    : formatLastUpdated(lastUpdated).startsWith('Yesterday')
                      ? 'bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.8)]'
                      : 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.8)]'
                    }`} />
                  <p className="text-sm font-bold tracking-wide text-gray-600 dark:text-gray-300">
                    Last Updated: <span className="font-medium text-gray-500 dark:text-gray-400">{formatLastUpdated(lastUpdated)}</span>
                  </p>
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
            <Link
              to="/admin"
              className="group flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-white dark:hover:bg-white/10 transition-all duration-300 text-gray-700 dark:text-white"
            >
              <Settings className="w-4 h-4 text-indigo-500 group-hover:rotate-90 transition-transform duration-500" />
              <span className="font-bold tracking-wide text-sm">Admin</span>
            </Link>
            <button
              onClick={handleLogout}
              className="group p-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-red-50 dark:hover:bg-red-500/10 transition-all duration-300 text-gray-400 hover:text-red-500"
              title="Sign Out"
            >
              <LogOut className="w-5 h-5 group-hover:-translate-x-0.5 transition-transform" />
            </button>
            <button
              onClick={() => setDarkMode(!darkMode)}
              className="group p-2.5 rounded-xl bg-white/70 dark:bg-white/5 backdrop-blur-xl border border-gray-200/50 dark:border-white/10 shadow-sm hover:shadow-lg hover:bg-white dark:hover:bg-white/10 transition-all duration-300"
            >
              {darkMode ? <Sun className="w-5 h-5 text-yellow-500 group-hover:rotate-90 transition-transform duration-500" /> : <Moon className="w-5 h-5 text-gray-700 group-hover:-rotate-12 transition-transform duration-300" />}
            </button>
          </div>
        </div>

        <div className="mb-12">
          <div className="flex items-center mb-6 pl-2 border-l-4 border-indigo-500">
            <h2 className="text-2xl font-extrabold text-gray-900 dark:text-white tracking-tight flex items-center gap-3 ml-2">
              <Wallet className="w-6 h-6 text-indigo-500" />
              Cash Flow
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {/* Current Balance */}
            <div className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group">
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-emerald-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <DollarSign className="w-6 h-6 text-emerald-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Current Balance</p>
                  <p className="text-sm font-bold text-emerald-600/70 dark:text-emerald-400/70">{bankAccountLabel}</p>
                </div>
              </div>
              <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight ml-16">
                {formatCurrency(checkingBalance)}
              </h3>
            </div>

            {/* Expected Balance */}
            <div
              className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group cursor-pointer"
              onClick={() => setShowExpectedBalanceDetails(true)}
            >
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-teal-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <TrendingUp className="w-6 h-6 text-teal-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Expected Balance</p>
                  <p className="text-sm font-bold text-teal-600/70 dark:text-teal-400/70">
                    {nextPaycheckObj ? 'Before next paycheck' : 'Through end of month'}
                  </p>
                </div>
              </div>
              <div className="flex items-baseline gap-2 ml-16">
                <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight">
                  {formatCurrency(expectedBalance)}
                </h3>
                <Info className="w-4 h-4 text-gray-300 dark:text-gray-600 group-hover:text-teal-500 transition-colors" />
              </div>
            </div>

            {/* Next Paycheck */}
            <div className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group">
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-indigo-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <Calendar className="w-6 h-6 text-indigo-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Next Paycheck</p>
                  <p className="text-sm font-bold text-indigo-600/70 dark:text-indigo-400/70">
                    {incomeSchedule.paycheckFrequency === 'none'
                      ? 'No recurring paycheck'
                      : `${getPaycheckFrequencyLabel(incomeSchedule.paycheckFrequency)} • ${formatCurrency(paycheckAmount)}`}
                  </p>
                </div>
              </div>
              <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight ml-16">
                {nextPaycheckDate}
              </h3>
            </div>
          </div>
        </div>

        {/* Investments */}
        <div className="mb-12">
          <div className="flex items-center mb-6 pl-2 border-l-4 border-emerald-500">
            <h2 className="text-2xl font-extrabold text-gray-900 dark:text-white tracking-tight flex items-center gap-3 ml-2">
              <TrendingUp className="w-6 h-6 text-emerald-500" />
              Investments
            </h2>
          </div>

          <div className="overflow-hidden rounded-[2rem] border border-gray-100 dark:border-gray-800/60 shadow-xl bg-white/70 dark:bg-[#111113]/50 backdrop-blur-xl">
            <table className="w-full">
              <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                <tr>
                  <th className="pl-4 sm:pl-6 pr-1 sm:pr-0 py-4 text-left text-xs sm:text-sm font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">
                    <span className="sm:hidden">Account</span>
                    <span className="hidden sm:inline">Type</span>
                  </th>
                  <th className="pl-1 sm:pl-0 pr-1 sm:pr-2 py-4 text-left text-xs sm:text-sm font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest hidden sm:table-cell">Brokerage</th>
                  <th className="pl-1 sm:pl-2 pr-4 sm:pr-6 py-4 text-center text-xs sm:text-sm font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest hidden sm:table-cell">Account</th>
                  <th className="px-4 sm:px-6 py-4 text-right text-xs sm:text-sm font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                {investments.map((investment) => (
                  <tr key={investment.id} className="hover:bg-indigo-50/50 dark:hover:bg-white/5 transition-colors duration-200">
                    <td className="pl-4 sm:pl-6 pr-1 sm:pr-0 py-3 sm:py-4 whitespace-nowrap">
                      <div className="text-sm sm:text-base font-medium text-gray-900 dark:text-white">{investment.type}</div>
                      <div className="text-xs text-gray-500 dark:text-gray-400 sm:hidden">{investment.brokerage}</div>
                    </td>
                    <td className="pl-1 sm:pl-0 pr-1 sm:pr-2 py-3 sm:py-4 whitespace-nowrap text-sm sm:text-base text-gray-700 dark:text-gray-300 hidden sm:table-cell">{investment.brokerage}</td>
                    <td className="pl-1 sm:pl-2 pr-4 sm:pr-6 py-3 sm:py-4 whitespace-nowrap text-sm font-mono text-gray-400 dark:text-gray-500 text-center hidden sm:table-cell">{investment.account || '—'}</td>
                    <td className="px-4 sm:px-6 py-3 sm:py-4 whitespace-nowrap text-sm sm:text-base font-mono text-gray-900 dark:text-gray-200 text-right">
                      {formatCurrency(investment.balance)}
                    </td>
                  </tr>
                ))}
                <tr className="bg-emerald-50/50 dark:bg-emerald-500/10 font-bold border-t border-emerald-200 dark:border-emerald-500/20">
                  <td className="px-4 sm:px-6 py-4 whitespace-nowrap text-sm sm:text-base text-emerald-800 dark:text-emerald-400">
                    <span className="hidden sm:inline">Total (Balance + Interest)</span>
                    <span className="sm:hidden">Total</span>
                  </td>
                  <td className="hidden sm:table-cell" colSpan={2}></td>
                  <td className="px-4 sm:px-6 py-3 sm:py-4 whitespace-nowrap text-base sm:text-lg font-mono text-emerald-700 dark:text-emerald-300 text-right" colSpan={2}>
                    {formatCurrency(investments.reduce((sum, inv) => sum + inv.balance + inv.interest_accrued, 0))}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        {/* Breakdown Modals */}
        <ExpectedBalanceModal
          isOpen={showExpectedBalanceDetails}
          onClose={() => setShowExpectedBalanceDetails(false)}
          activeView={activeProjectionView}
          setActiveView={setActiveProjectionView}
          projections={projectionViews}
          oneMonthDailyPoints={oneMonthDailyPoints}
          twoMonthDailyPoints={twoMonthDailyPoints}
          nextMonthOnlyDailyPoints={nextMonthOnlyDailyPoints}
          nextMonthLabel={nextMonthLabel}
          includeAllBillSources={includeAllBillSources}
          setIncludeAllBillSources={setIncludeAllBillSources}
          startingBalance={checkingBalance}
          bankingAccounts={bankingAccounts}
        />

        <BreakdownModal
          isOpen={showRemainingDueDetails}
          onClose={() => setShowRemainingDueDetails(false)}
          title="Credit Card: Remaining Due"
          totalLabel="Total Unpaid"
          totalAmount={remainingDueMonth}
          items={remainingDueMonthList}
          accentColor="orange"
        />

        <BreakdownModal
          isOpen={showDueThisWeekDetails}
          onClose={() => setShowDueThisWeekDetails(false)}
          title="Credit Card: Due This Week"
          totalLabel="Weekly Total"
          totalAmount={remainingDueWeek}
          items={remainingDueWeekList}
          accentColor="purple"
        />

        <BreakdownModal
          isOpen={showRemainingBillsDetails}
          onClose={() => setShowRemainingBillsDetails(false)}
          title="Bills: Remaining Due"
          totalLabel="Total Unpaid"
          totalAmount={remainingBills}
          items={remainingBillsList}
          accentColor="rose"
        />

        <BreakdownModal
          isOpen={showBillsDueWeekDetails}
          onClose={() => setShowBillsDueWeekDetails(false)}
          title="Bills: Due This Week"
          totalLabel="Weekly Total"
          totalAmount={billsDueWeek}
          items={billsDueWeekList}
          accentColor="violet"
        />

        <div className="mb-12">
          <div className="flex items-center mb-6 pl-2 border-l-4 border-purple-500">
            <h2 className="text-2xl font-extrabold text-gray-900 dark:text-white tracking-tight flex items-center gap-3 ml-2">
              <CreditCard className="w-6 h-6 text-purple-500" />
              Credit Profile
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {/* Utilization */}
            <div className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group">
              <div className="flex items-center gap-4 mb-4">
                <div className={`p-3 rounded-2xl group-hover:scale-110 transition-transform duration-300 ${creditUtilization < 30 ? 'bg-blue-500/10' :
                  creditUtilization < 50 ? 'bg-yellow-500/10' :
                    'bg-red-500/10'
                  }`}>
                  <CreditCard className={`w-6 h-6 ${creditUtilization < 30 ? 'text-blue-500' :
                    creditUtilization < 50 ? 'text-yellow-500' :
                      'text-red-500'
                    }`} />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Total Balance</p>
                  <p className={`text-sm font-bold ${creditUtilization < 30 ? 'text-blue-600/70 dark:text-blue-400/70' :
                    creditUtilization < 50 ? 'text-yellow-600/70 dark:text-yellow-400/70' :
                      'text-red-600/70 dark:text-red-400/70'
                    }`}>{creditUtilization.toFixed(1)}% Utilization • ${totalCreditLimit.toLocaleString('en-US', { maximumFractionDigits: 0 })} Limit</p>
                </div>
              </div>
              <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight ml-16">
                {formatCurrency(totalBalance)}
              </h3>
            </div>

            {/* Remaining Due Month */}
            <div
              className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group cursor-pointer"
              onClick={() => setShowRemainingDueDetails(true)}
            >
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-orange-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <Calendar className="w-6 h-6 text-orange-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Current Month Due</p>
                  <p className="text-sm font-bold text-orange-600/70 dark:text-orange-400/70">Remaining for {currentMonthLong}</p>
                </div>
              </div>
              <div className="flex items-baseline gap-2 ml-16">
                <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight">
                  {formatCurrency(remainingDueMonth)}
                </h3>
                <Info className="w-4 h-4 text-gray-300 dark:text-gray-600 group-hover:text-orange-500 transition-colors" />
              </div>
            </div>

            {/* Due This Week */}
            <div
              className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group cursor-pointer"
              onClick={() => setShowDueThisWeekDetails(true)}
            >
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-purple-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <TrendingUp className="w-6 h-6 text-purple-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Due This Week</p>
                  <p className="text-sm font-bold text-purple-600/70 dark:text-purple-400/70">Due by Friday {fridayDate}</p>
                </div>
              </div>
              <div className="flex items-baseline gap-2 ml-16">
                <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight">
                  {formatCurrency(remainingDueWeek)}
                </h3>
                <Info className="w-4 h-4 text-gray-300 dark:text-gray-600 group-hover:text-purple-500 transition-colors" />
              </div>
            </div>
          </div>
        </div>

        <div className="mb-12">
          <div className="flex items-center mb-6 pl-2 border-l-4 border-cyan-500">
            <h2 className="text-2xl font-extrabold text-gray-900 dark:text-white tracking-tight flex items-center gap-3 ml-2">
              <FileText className="w-6 h-6 text-cyan-500" />
              Upcoming Obligations
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {/* Total Bills */}
            <div className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group">
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-cyan-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <DollarSign className="w-6 h-6 text-cyan-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Total Bills</p>
                  <p className="text-sm font-bold text-cyan-600/70 dark:text-cyan-400/70">Monthly obligations</p>
                </div>
              </div>
              <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight ml-16">
                {formatCurrency(totalBillsAmount)}
              </h3>
            </div>

            {/* Remaining Bills Month */}
            <div
              className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group cursor-pointer"
              onClick={() => setShowRemainingBillsDetails(true)}
            >
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-rose-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <Calendar className="w-6 h-6 text-rose-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Current Month Due</p>
                  <p className="text-sm font-bold text-rose-600/70 dark:text-rose-400/70">Remaining for {currentMonthLong}</p>
                </div>
              </div>
              <div className="flex items-baseline gap-2 ml-16">
                <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight">
                  {formatCurrency(remainingBills)}
                </h3>
                <Info className="w-4 h-4 text-gray-300 dark:text-gray-600 group-hover:text-rose-500 transition-colors" />
              </div>
            </div>

            {/* Bills Due Week */}
            <div
              className="bg-white dark:bg-gray-900/50 border border-gray-100 dark:border-gray-800 rounded-[2rem] p-6 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:scale-[1.01] transition-all duration-300 group cursor-pointer"
              onClick={() => setShowBillsDueWeekDetails(true)}
            >
              <div className="flex items-center gap-4 mb-4">
                <div className="p-3 bg-violet-500/10 rounded-2xl group-hover:scale-110 transition-transform duration-300">
                  <TrendingUp className="w-6 h-6 text-violet-500" />
                </div>
                <div>
                  <p className="text-sm font-black text-gray-400 dark:text-gray-500 uppercase tracking-widest">Due This Week</p>
                  <p className="text-sm font-bold text-violet-600/70 dark:text-violet-400/70">Due by Friday {fridayDate}</p>
                </div>
              </div>
              <div className="flex items-baseline gap-2 ml-16">
                <h3 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight">
                  {formatCurrency(billsDueWeek)}
                </h3>
                <Info className="w-4 h-4 text-gray-300 dark:text-gray-600 group-hover:text-violet-500 transition-colors" />
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white/70 dark:bg-[#111113]/50 backdrop-blur-xl border border-gray-100 dark:border-gray-800/60 rounded-[2rem] shadow-xl overflow-hidden mb-8 transition-colors group">
          <div
            className="p-8 flex justify-between items-center cursor-pointer hover:bg-gray-50/50 dark:hover:bg-white/5 transition-all duration-300"
            onClick={() => setIsCardDetailsOpen(!isCardDetailsOpen)}
          >
            <div className="flex items-center gap-4">
              <div className="p-3 rounded-2xl bg-indigo-50/50 dark:bg-indigo-500/10 group-hover:scale-110 transition-transform">
                <CreditCard className="w-6 h-6 text-indigo-500" />
              </div>
              <h2 className="text-xl font-extrabold text-gray-900 dark:text-white tracking-tight">Credit Card Details Breakdown</h2>
            </div>
            <div className={`p-2 rounded-full transition-colors ${isCardDetailsOpen ? 'bg-indigo-50 dark:bg-indigo-500/10' : 'bg-gray-50 dark:bg-gray-800'}`}>
              {isCardDetailsOpen ? (
                <ChevronUp className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
              ) : (
                <ChevronDown className="w-6 h-6 text-gray-500 dark:text-gray-400" />
              )}
            </div>
          </div>
          {isCardDetailsOpen && (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                  <tr>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Card</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Balance</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Limit</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Utilization</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Payment Due</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Due Date</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                  {creditCards.map((card, index) => {
                    const cardUtilization = card.creditLimit > 0 ? (card.currentBalance / card.creditLimit) * 100 : 0;
                    const { status: cardStatus } = getCardDisplayStatus(
                      card,
                      currentMonthPrefix,
                      paymentRecords,
                      paymentRecordsAvailable
                    );
                    const isRowPaid = cardStatus === 'paid' || cardStatus === 'paid_next_cycle';
                    return (
                      <tr key={card.id || index} className={isDueThisWeek(card.dueDate, isRowPaid) ? "bg-rose-50/80 dark:bg-rose-500/10 hover:bg-rose-100/80 dark:hover:bg-rose-500/20 transition-colors duration-200 border-l-2 border-rose-500" : "hover:bg-indigo-50/50 dark:hover:bg-white/5 transition-colors duration-200 border-l-2 border-transparent"}>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-base font-medium text-gray-900 dark:text-white">{card.issuer}</div>
                          <div className="text-base text-gray-500 dark:text-gray-400">{card.name}</div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-900 dark:text-gray-200">
                          {formatCurrency(card.currentBalance)}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-500 dark:text-gray-400">
                          ${card.creditLimit.toLocaleString('en-US', { maximumFractionDigits: 0 })}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base">
                          <span className={`font-medium ${cardUtilization < 30 ? 'text-green-600' :
                            cardUtilization < 50 ? 'text-yellow-600' :
                              'text-red-600'
                            }`}>
                            {cardUtilization.toFixed(1)}%
                          </span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-900 dark:text-gray-200">
                          {formatCurrency(card.paymentDue)}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-900 dark:text-gray-200">
                          {card.dueDate}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          {cardStatus === 'paid_next_cycle' ? (
                            <span className="inline-flex text-xs px-2 py-1 bg-emerald-100 dark:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 rounded-full font-medium whitespace-nowrap">
                              Paid ({currentMonthShort})
                            </span>
                          ) : cardStatus === 'paid' ? (
                            <span className="inline-flex text-xs px-2 py-1 bg-emerald-100 dark:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 rounded-full font-medium whitespace-nowrap">
                              Paid
                            </span>
                          ) : cardStatus === 'upcoming_next_month' ? (
                            <span className="inline-flex text-xs px-2 py-1 bg-indigo-100 dark:bg-indigo-500/20 text-indigo-600 dark:text-indigo-300 rounded-full font-medium whitespace-nowrap">
                              Next Month
                            </span>
                          ) : (
                            <span className="inline-flex text-xs px-2 py-1 bg-amber-100 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 rounded-full font-medium whitespace-nowrap">
                              Due
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white/70 dark:bg-[#111113]/50 backdrop-blur-xl border border-gray-100 dark:border-gray-800/60 rounded-[2rem] shadow-xl overflow-hidden transition-colors group">
          <div
            className="p-8 flex justify-between items-center cursor-pointer hover:bg-gray-50/50 dark:hover:bg-white/5 transition-all duration-300"
            onClick={() => setIsBillDetailsOpen(!isBillDetailsOpen)}
          >
            <div className="flex items-center gap-4">
              <div className="p-3 rounded-2xl bg-indigo-50/50 dark:bg-indigo-500/10 group-hover:scale-110 transition-transform">
                <FileText className="w-6 h-6 text-indigo-500" />
              </div>
              <h2 className="text-xl font-extrabold text-gray-900 dark:text-white tracking-tight">Bill Details Breakdown</h2>
            </div>
            <div className={`p-2 rounded-full transition-colors ${isBillDetailsOpen ? 'bg-indigo-50 dark:bg-indigo-500/10' : 'bg-gray-50 dark:bg-gray-800'}`}>
              {isBillDetailsOpen ? (
                <ChevronUp className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
              ) : (
                <ChevronDown className="w-6 h-6 text-gray-500 dark:text-gray-400" />
              )}
            </div>
          </div>
          {isBillDetailsOpen && (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-black/5 dark:bg-white/5 border-b border-gray-200 dark:border-white/10">
                  <tr>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Bill</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Frequency</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Amount</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Due Date</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-widest">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                  {bills.map((bill, index) => {
                    const freq = (bill.frequency || 'Monthly').toLowerCase();
                    const billMonth = bill.dueDateIso
                      ? bill.dueDateIso.slice(0, 7)
                      : (getMonthPrefix(bill.dueDate) || currentMonthPrefix);
                    const billTargetMonth = (freq === 'yearly' || freq === 'biannual') ? billMonth : currentMonthPrefix;
                    const isBillPaid = isCyclePaidForChecklist('bill', bill, billTargetMonth, paymentRecords, paymentRecordsAvailable);

                    return (
                      <tr key={bill.id || index} className={isDueThisWeek(bill.dueDate, isBillPaid) ? "bg-rose-50/80 dark:bg-rose-500/10 hover:bg-rose-100/80 dark:hover:bg-rose-500/20 transition-colors duration-200 border-l-2 border-rose-500" : "hover:bg-indigo-50/50 dark:hover:bg-white/5 transition-colors duration-200 border-l-2 border-transparent"}>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-base font-medium text-gray-900 dark:text-white">{bill.bill}</div>
                          <div className="text-base text-gray-500 dark:text-gray-400">{bill.name}</div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-500 dark:text-gray-400">
                          {bill.frequency}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-900 dark:text-gray-200">
                          {formatCurrency(bill.amount)}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-base text-gray-900 dark:text-gray-200">
                          {bill.dueDate}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          {isBillPaid ? (
                            <span className="inline-flex text-xs px-2 py-1 bg-emerald-100 dark:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 rounded-full font-medium whitespace-nowrap">
                              Paid
                            </span>
                          ) : (
                            <span className="inline-flex text-xs px-2 py-1 bg-amber-100 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 rounded-full font-medium whitespace-nowrap">
                              Due
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default Dashboard;
