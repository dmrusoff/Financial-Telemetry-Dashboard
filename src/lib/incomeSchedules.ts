export type PaycheckFrequency =
  | 'weekly'
  | 'biweekly'
  | 'semimonthly_1_15'
  | 'semimonthly_15_last'
  | 'semimonthly_custom'
  | 'monthly'
  | 'none';

export type SocialSecuritySchedule =
  | 'none'
  | 'second_wednesday'
  | 'third_wednesday'
  | 'fourth_wednesday'
  | 'third_of_month'
  | 'first_of_month';

export interface IncomeScheduleConfig {
  paycheckFrequency: PaycheckFrequency;
  paycheckReferenceDate: string; // YYYY-MM-DD anchor for weekly & biweekly
  paycheckMonthlyDay: number; // 1-31 (31 clamps to last day of month)
  paycheckSemiMonthlyDays: [number, number]; // two days 1-31 for semimonthly_custom
  adjustWeekendToFriday: boolean; // shift Sat/Sun fixed paydays to preceding Friday
  socialSecuritySchedule: SocialSecuritySchedule;
}

export const INCOME_SCHEDULE_META_KEY = 'income_schedule_config';

export const PAYCHECK_FREQUENCY_OPTIONS: Array<{
  value: PaycheckFrequency;
  label: string;
  description: string;
}> = [
  { value: 'biweekly', label: 'Bi-weekly (Every 2 Weeks)', description: '26 paychecks/year anchored to a payday date' },
  { value: 'weekly', label: 'Weekly (Every Week)', description: '52 paychecks/year anchored to a payday date' },
  { value: 'semimonthly_1_15', label: 'Semi-monthly (1st & 15th)', description: '24 paychecks/year on the 1st and 15th' },
  { value: 'semimonthly_15_last', label: 'Semi-monthly (15th & Last Day)', description: '24 paychecks/year on the 15th and month end' },
  { value: 'semimonthly_custom', label: 'Semi-monthly (Custom Days)', description: '24 paychecks/year on two chosen days of the month' },
  { value: 'monthly', label: 'Monthly', description: '12 paychecks/year on a chosen day of the month' },
  { value: 'none', label: 'None / Irregular', description: 'No recurring employer paycheck projected' },
];

export const SOCIAL_SECURITY_SCHEDULE_OPTIONS: Array<{
  value: SocialSecuritySchedule;
  label: string;
  description: string;
}> = [
  { value: 'none', label: 'None (Not Receiving)', description: 'Default for non-recipients — no Social Security projected' },
  { value: 'second_wednesday', label: '2nd Wednesday (Birth date 1st–10th)', description: 'Standard SSA schedule for birthdays 1st–10th (post-May 1997)' },
  { value: 'third_wednesday', label: '3rd Wednesday (Birth date 11th–20th)', description: 'Standard SSA schedule for birthdays 11th–20th (post-May 1997)' },
  { value: 'fourth_wednesday', label: '4th Wednesday (Birth date 21st–31st)', description: 'Standard SSA schedule for birthdays 21st–31st (post-May 1997)' },
  { value: 'third_of_month', label: '3rd of the Month (Pre-May 1997 / SS + SSI)', description: 'Started before May 1997 or receive both Social Security and SSI' },
  { value: 'first_of_month', label: '1st of the Month (SSI)', description: 'Supplemental Security Income (shifted to Friday if weekend)' },
];

const VALID_PAYCHECK_FREQUENCIES = new Set<PaycheckFrequency>([
  'weekly',
  'biweekly',
  'semimonthly_1_15',
  'semimonthly_15_last',
  'semimonthly_custom',
  'monthly',
  'none',
]);

const VALID_SS_SCHEDULES = new Set<SocialSecuritySchedule>([
  'none',
  'second_wednesday',
  'third_wednesday',
  'fourth_wednesday',
  'third_of_month',
  'first_of_month',
]);

function clampDay(day: number): number {
  if (!Number.isFinite(day)) return 1;
  return Math.max(1, Math.min(31, Math.round(day)));
}

function parseSemiMonthlyDays(raw: string | undefined): [number, number] {
  if (!raw) return [1, 15];
  const parts = String(raw)
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
  if (parts.length >= 2) {
    const d1 = clampDay(parts[0]);
    const d2 = clampDay(parts[1]);
    return d1 <= d2 ? [d1, d2] : [d2, d1];
  }
  return [1, 15];
}

export function normalizeIncomeScheduleConfig(
  raw?: Partial<IncomeScheduleConfig> | null,
  fallback?: IncomeScheduleConfig
): IncomeScheduleConfig {
  const base = fallback || getDefaultIncomeScheduleFromEnv();
  const freq = VALID_PAYCHECK_FREQUENCIES.has(raw?.paycheckFrequency as PaycheckFrequency)
    ? (raw!.paycheckFrequency as PaycheckFrequency)
    : base.paycheckFrequency;
  const refDate =
    raw?.paycheckReferenceDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.paycheckReferenceDate)
      ? raw.paycheckReferenceDate
      : base.paycheckReferenceDate;
  const monthlyDay =
    raw?.paycheckMonthlyDay !== undefined ? clampDay(Number(raw.paycheckMonthlyDay)) : base.paycheckMonthlyDay;

  let semiDays: [number, number] = base.paycheckSemiMonthlyDays;
  if (Array.isArray(raw?.paycheckSemiMonthlyDays) && raw!.paycheckSemiMonthlyDays.length >= 2) {
    const a = clampDay(Number(raw!.paycheckSemiMonthlyDays[0]));
    const b = clampDay(Number(raw!.paycheckSemiMonthlyDays[1]));
    semiDays = a <= b ? [a, b] : [b, a];
  }

  const ssSched = VALID_SS_SCHEDULES.has(raw?.socialSecuritySchedule as SocialSecuritySchedule)
    ? (raw!.socialSecuritySchedule as SocialSecuritySchedule)
    : base.socialSecuritySchedule;

  return {
    paycheckFrequency: freq,
    paycheckReferenceDate: refDate,
    paycheckMonthlyDay: monthlyDay,
    paycheckSemiMonthlyDays: semiDays,
    adjustWeekendToFriday:
      typeof raw?.adjustWeekendToFriday === 'boolean'
        ? raw.adjustWeekendToFriday
        : base.adjustWeekendToFriday,
    socialSecuritySchedule: ssSched,
  };
}

export function getDefaultIncomeScheduleFromEnv(): IncomeScheduleConfig {
  const envFreq = import.meta.env.VITE_PAYCHECK_FREQUENCY as PaycheckFrequency | undefined;
  const envRef = import.meta.env.VITE_PAYCHECK_REFERENCE_DATE as string | undefined;
  const envMonthlyDay = import.meta.env.VITE_PAYCHECK_MONTHLY_DAY as string | undefined;
  const envSemiDays = import.meta.env.VITE_PAYCHECK_SEMI_MONTHLY_DAYS as string | undefined;
  const envSs = import.meta.env.VITE_SOCIAL_SECURITY_SCHEDULE as SocialSecuritySchedule | undefined;

  return {
    paycheckFrequency: VALID_PAYCHECK_FREQUENCIES.has(envFreq as PaycheckFrequency)
      ? (envFreq as PaycheckFrequency)
      : 'biweekly',
    paycheckReferenceDate: envRef && /^\d{4}-\d{2}-\d{2}$/.test(envRef) ? envRef : '2026-01-02',
    paycheckMonthlyDay: envMonthlyDay ? clampDay(Number.parseInt(envMonthlyDay, 10)) : 1,
    paycheckSemiMonthlyDays: parseSemiMonthlyDays(envSemiDays),
    adjustWeekendToFriday: true,
    socialSecuritySchedule: VALID_SS_SCHEDULES.has(envSs as SocialSecuritySchedule)
      ? (envSs as SocialSecuritySchedule)
      : 'none',
  };
}

function localDateToUTC(d: Date): Date {
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

function utcDateToLocal(d: Date): Date {
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
}

function parseISOToUTC(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function makeClampedUTCDate(year: number, monthZeroBased: number, targetDay: number): Date {
  const normalizedMonth = new Date(Date.UTC(year, monthZeroBased, 1));
  const y = normalizedMonth.getUTCFullYear();
  const m = normalizedMonth.getUTCMonth();
  const maxDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(targetDay, maxDay)));
}

function adjustWeekendUTC(d: Date, enabled: boolean): Date {
  if (!enabled) return d;
  const dow = d.getUTCDay();
  if (dow === 6) {
    const shifted = new Date(d);
    shifted.setUTCDate(shifted.getUTCDate() - 1);
    return shifted;
  }
  if (dow === 0) {
    const shifted = new Date(d);
    shifted.setUTCDate(shifted.getUTCDate() - 2);
    return shifted;
  }
  return d;
}

function getNthWednesdayUTC(year: number, monthZeroBased: number, nth: 2 | 3 | 4): Date {
  const normalizedMonth = new Date(Date.UTC(year, monthZeroBased, 1));
  const y = normalizedMonth.getUTCFullYear();
  const m = normalizedMonth.getUTCMonth();
  const d = new Date(Date.UTC(y, m, 1));
  while (d.getUTCDay() !== 3) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  d.setUTCDate(d.getUTCDate() + (nth - 1) * 7);
  return d;
}

export function getPaycheckDatesInRange(
  startExclusive: Date,
  endExclusive: Date,
  config: IncomeScheduleConfig
): Date[] {
  if (config.paycheckFrequency === 'none') return [];

  const startMs = localDateToUTC(startExclusive).getTime();
  const endMs = localDateToUTC(endExclusive).getTime();
  if (endMs <= startMs) return [];

  if (config.paycheckFrequency === 'weekly' || config.paycheckFrequency === 'biweekly') {
    const stepDays = config.paycheckFrequency === 'weekly' ? 7 : 14;
    const cursor = parseISOToUTC(config.paycheckReferenceDate || '2026-01-02');
    if (Number.isNaN(cursor.getTime())) return [];

    // Fast-forward safely if anchor is far in the past
    if (cursor.getTime() <= startMs) {
      const diffDays = Math.floor((startMs - cursor.getTime()) / (1000 * 60 * 60 * 24));
      const jumps = Math.floor(diffDays / stepDays);
      if (jumps > 0) {
        cursor.setUTCDate(cursor.getUTCDate() + jumps * stepDays);
      }
      while (cursor.getTime() <= startMs) {
        cursor.setUTCDate(cursor.getUTCDate() + stepDays);
      }
    }

    const results: Date[] = [];
    while (cursor.getTime() < endMs) {
      if (cursor.getTime() > startMs) {
        results.push(utcDateToLocal(cursor));
      }
      cursor.setUTCDate(cursor.getUTCDate() + stepDays);
    }
    return results;
  }

  const startUTC = new Date(startMs);
  const endUTC = new Date(endMs);
  const totalMonths =
    (endUTC.getUTCFullYear() - startUTC.getUTCFullYear()) * 12 +
    (endUTC.getUTCMonth() - startUTC.getUTCMonth());

  const seen = new Set<number>();
  const datesUTC: Date[] = [];

  for (let m = -1; m <= totalMonths + 1; m++) {
    const y = startUTC.getUTCFullYear();
    const month = startUTC.getUTCMonth() + m;
    let rawDates: Date[] = [];

    if (config.paycheckFrequency === 'semimonthly_1_15') {
      rawDates = [makeClampedUTCDate(y, month, 1), makeClampedUTCDate(y, month, 15)];
    } else if (config.paycheckFrequency === 'semimonthly_15_last') {
      rawDates = [makeClampedUTCDate(y, month, 15), makeClampedUTCDate(y, month, 31)];
    } else if (config.paycheckFrequency === 'semimonthly_custom') {
      const [d1, d2] = config.paycheckSemiMonthlyDays;
      rawDates = [makeClampedUTCDate(y, month, d1), makeClampedUTCDate(y, month, d2)];
    } else if (config.paycheckFrequency === 'monthly') {
      rawDates = [makeClampedUTCDate(y, month, config.paycheckMonthlyDay)];
    }

    for (const raw of rawDates) {
      const adjusted = adjustWeekendUTC(raw, config.adjustWeekendToFriday);
      const ms = adjusted.getTime();
      if (ms > startMs && ms < endMs && !seen.has(ms)) {
        seen.add(ms);
        datesUTC.push(adjusted);
      }
    }
  }

  datesUTC.sort((a, b) => a.getTime() - b.getTime());
  return datesUTC.map(utcDateToLocal);
}

export function getNextPaycheckDate(today: Date, config: IncomeScheduleConfig): Date | null {
  if (config.paycheckFrequency === 'none') return null;
  const endHorizon = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 65, 0, 0, 0, 0);
  const upcoming = getPaycheckDatesInRange(today, endHorizon, config);
  return upcoming.length > 0 ? upcoming[0] : null;
}

export function getSocialSecurityDatesInRange(
  startExclusive: Date,
  endExclusive: Date,
  config: IncomeScheduleConfig
): Date[] {
  if (config.socialSecuritySchedule === 'none') return [];

  const startMs = localDateToUTC(startExclusive).getTime();
  const endMs = localDateToUTC(endExclusive).getTime();
  if (endMs <= startMs) return [];

  const startUTC = new Date(startMs);
  const endUTC = new Date(endMs);
  const totalMonths =
    (endUTC.getUTCFullYear() - startUTC.getUTCFullYear()) * 12 +
    (endUTC.getUTCMonth() - startUTC.getUTCMonth());

  const seen = new Set<number>();
  const datesUTC: Date[] = [];

  for (let m = -1; m <= totalMonths + 1; m++) {
    const y = startUTC.getUTCFullYear();
    const month = startUTC.getUTCMonth() + m;
    let candidate: Date | null = null;

    if (config.socialSecuritySchedule === 'second_wednesday') {
      candidate = getNthWednesdayUTC(y, month, 2);
    } else if (config.socialSecuritySchedule === 'third_wednesday') {
      candidate = getNthWednesdayUTC(y, month, 3);
    } else if (config.socialSecuritySchedule === 'fourth_wednesday') {
      candidate = getNthWednesdayUTC(y, month, 4);
    } else if (config.socialSecuritySchedule === 'third_of_month') {
      candidate = adjustWeekendUTC(makeClampedUTCDate(y, month, 3), true);
    } else if (config.socialSecuritySchedule === 'first_of_month') {
      candidate = adjustWeekendUTC(makeClampedUTCDate(y, month, 1), true);
    }

    if (candidate) {
      const ms = candidate.getTime();
      if (ms > startMs && ms < endMs && !seen.has(ms)) {
        seen.add(ms);
        datesUTC.push(candidate);
      }
    }
  }

  datesUTC.sort((a, b) => a.getTime() - b.getTime());
  return datesUTC.map(utcDateToLocal);
}

export function getPaycheckFrequencyLabel(freq: PaycheckFrequency): string {
  switch (freq) {
    case 'weekly':
      return 'Weekly';
    case 'biweekly':
      return 'Bi-weekly';
    case 'semimonthly_1_15':
      return 'Semi-monthly (1st & 15th)';
    case 'semimonthly_15_last':
      return 'Semi-monthly (15th & Last)';
    case 'semimonthly_custom':
      return 'Semi-monthly (Custom)';
    case 'monthly':
      return 'Monthly';
    case 'none':
      return 'None';
  }
}

export function getSocialSecurityScheduleLabel(sched: SocialSecuritySchedule): string {
  switch (sched) {
    case 'none':
      return 'None';
    case 'second_wednesday':
      return '2nd Wednesday';
    case 'third_wednesday':
      return '3rd Wednesday';
    case 'fourth_wednesday':
      return '4th Wednesday';
    case 'third_of_month':
      return '3rd of Month';
    case 'first_of_month':
      return '1st of Month (SSI)';
  }
}

export async function loadIncomeScheduleConfig(client: any): Promise<{
  userId: string | null;
  hasSavedConfig: boolean;
  config: IncomeScheduleConfig;
}> {
  const defaults = getDefaultIncomeScheduleFromEnv();
  try {
    const [{ data: metaRows }, { data: authData }] = await Promise.all([
      client.from('dashboard_metadata').select('*'),
      client.auth.getUser(),
    ]);
    const rows = metaRows || [];
    const userId = authData?.user?.id || rows.find((r: any) => r.user_id)?.user_id || null;
    const configRow = rows.find((r: any) => r.key === INCOME_SCHEDULE_META_KEY);
    if (!configRow?.value) {
      return { userId, hasSavedConfig: false, config: defaults };
    }
    const parsed = JSON.parse(configRow.value);
    return {
      userId,
      hasSavedConfig: true,
      config: normalizeIncomeScheduleConfig(parsed, defaults),
    };
  } catch {
    return { userId: null, hasSavedConfig: false, config: defaults };
  }
}

export async function saveIncomeScheduleConfig(
  client: any,
  nextConfig: IncomeScheduleConfig,
  explicitUserId?: string | null
): Promise<IncomeScheduleConfig> {
  const normalized = normalizeIncomeScheduleConfig(nextConfig);
  let userId = explicitUserId;
  if (!userId) {
    const loaded = await loadIncomeScheduleConfig(client);
    userId = loaded.userId;
  }
  if (userId) {
    await client.from('dashboard_metadata').upsert(
      {
        user_id: userId,
        key: INCOME_SCHEDULE_META_KEY,
        value: JSON.stringify(normalized),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,key' }
    );
  }
  return normalized;
}
