/**
 * Booking slot helpers for the patient appointment picker.
 *
 * Clinic hours are free text in the `clinics` table ("Mon–Sat 9:00 AM – 5:00 PM", "9am-6pm", …).
 * We read what we safely can from them, per weekday (including split shifts / lunch breaks), and
 * fall back to a 9 AM – 5 PM day, so the picker always offers sensible slots. The doctor still
 * confirms the exact time.
 */
/** Matches SLOT_MINUTES in lib/db/appointments and clinics.slot_minutes on the server. Kept local
 * so this module stays free of the Supabase client (unit-testable). */
export const DEFAULT_SLOT_MINUTES = 30;

export type DayHours = {
  /** Minutes after midnight the first slot can start. */
  openMin: number;
  /** Minutes after midnight the clinic closes (last slot ends here). */
  closeMin: number;
};

export type ClinicHours = DayHours & {
  /** Span per weekday (index 0 = Sunday); null = closed that day. The top-level openMin /
   * closeMin are the earliest opening and latest closing across the week. */
  byDay: (DayHours | null)[];
  /** Individual open blocks per weekday (index 0 = Sunday), e.g. morning + afternoon around a
   * lunch break. Empty array when closed that day. */
  rangesByDay: DayHours[][];
  /** Weekdays (0 = Sunday) with no slots. */
  closedDays: number[];
  /** True when the hours came from the clinic's own text, not the fallback. */
  parsed: boolean;
};

const DEFAULT_DAY: DayHours = { openMin: 9 * 60, closeMin: 17 * 60 };

export const DEFAULT_HOURS: ClinicHours = {
  ...DEFAULT_DAY,
  byDay: Array.from({ length: 7 }, () => DEFAULT_DAY),
  rangesByDay: Array.from({ length: 7 }, () => [DEFAULT_DAY]),
  closedDays: [],
  parsed: false,
};

/** How many days ahead the patient can pick from. */
export const BOOKING_WINDOW_DAYS = 14;

export type SlotOptions = {
  slotMinutes?: number;
  timeZone?: string | null;
};

function resolveSlotMinutes(slotMinutes?: number): number {
  if (typeof slotMinutes === "number" && Number.isFinite(slotMinutes) && slotMinutes >= 5) {
    return Math.round(slotMinutes);
  }
  return DEFAULT_SLOT_MINUTES;
}

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY = "\\b(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*\\.?";
const SEP = "\\s*(?:-|–|—|\\bto\\b|\\bthru\\b|\\bthrough\\b|\\buntil\\b|\\btill\\b)\\s*";
const TIME = "(\\d{1,2})(?:[:.](\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|nn|noon)?";
const TIME_RANGE_RE = new RegExp(`^${TIME}${SEP}${TIME}$`, "i");

/**
 * One left-to-right pass over the text. Alternation order matters: "7 days" must win over a bare
 * "7", and a day range over a single day.
 */
const TOKEN_RE = new RegExp(
  [
    "(?<all>\\b(?:daily|everyday|every\\s*day|7\\s*days(?:\\s*a\\s*week)?)\\b)",
    "(?<weekdays>\\bweekdays?\\b)",
    "(?<weekends>\\bweekends?\\b)",
    `(?<times>${TIME}${SEP}${TIME})`,
    `(?<dayRange>${DAY}${SEP}${DAY})`,
    `(?<day>${DAY})`,
    "(?<closed>\\bclosed\\b)",
  ].join("|"),
  "gi",
);

type Mer = "am" | "pm" | null;
type Hit = { h: number; m: number; mer: Mer };

function toMinutes({ h, m, mer }: Hit): number {
  if (mer === null) return h * 60 + m; // 24h or bare hour, fixed up by the caller
  return ((h % 12) + (mer === "pm" ? 12 : 0)) * 60 + m;
}

function readMer(raw: string | undefined): Mer {
  const v = raw?.toLowerCase().replace(/\./g, "");
  if (v === "am") return "am";
  if (v === "pm" || v === "nn" || v === "noon") return "pm";
  return null;
}

/** "9:00 AM – 5:00 PM", "9-5", "1-5", "1-8pm", "08:30-17:30" → minutes, or null when invalid. */
function readRange(text: string): DayHours | null {
  const m = text.match(TIME_RANGE_RE);
  if (!m) return null;
  const a: Hit = { h: Number(m[1]), m: Number(m[2] ?? 0), mer: readMer(m[3]) };
  const b: Hit = { h: Number(m[4]), m: Number(m[5] ?? 0), mer: readMer(m[6]) };
  if (a.h > 23 || b.h > 23 || a.m > 59 || b.m > 59) return null;
  let open = toMinutes(a);
  let close = toMinutes(b);
  // "1-5" or "1-8pm" → 1 PM open (adjust open before close so "1-5" becomes 13:00–17:00).
  if (a.mer === null && open < 6 * 60) open += 12 * 60;
  // "9-5" or "1-5" with no closing meridiem → afternoon close.
  if (b.mer === null && close <= open && close + 12 * 60 > open) close += 12 * 60;
  const sane = open >= 5 * 60 && close <= 23 * 60 && close - open >= 60;
  return sane ? { openMin: open, closeMin: close } : null;
}

function dayIndex(name: string): number {
  return DAY_NAMES.indexOf(name.trim().slice(0, 3).toLowerCase());
}

/** Inclusive weekday range; "Tue–Sun" wraps through the week. */
function dayRange(from: number, to: number): number[] {
  if (from < 0 || to < 0) return [];
  const out: number[] = [];
  for (let d = from; out.length < 7; d = (d + 1) % 7) {
    out.push(d);
    if (d === to) break;
  }
  return out;
}

type Item =
  | { kind: "days"; days: number[] }
  | { kind: "times"; ranges: DayHours[]; hadInvalid: boolean }
  | { kind: "closed" };

function tokenize(text: string): Item[] {
  const items: Item[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const g = m.groups ?? {};
    let item: Item;
    if (g.all) item = { kind: "days", days: [0, 1, 2, 3, 4, 5, 6] };
    else if (g.weekdays) item = { kind: "days", days: [1, 2, 3, 4, 5] };
    else if (g.weekends) item = { kind: "days", days: [0, 6] };
    else if (g.times) {
      const h = readRange(g.times);
      item = { kind: "times", ranges: h ? [h] : [], hadInvalid: h === null };
    } else if (g.dayRange) {
      const [from, to] = g.dayRange.split(new RegExp(SEP, "i"));
      item = { kind: "days", days: dayRange(dayIndex(from), dayIndex(to)) };
    } else if (g.day) item = { kind: "days", days: [dayIndex(g.day)].filter((d) => d >= 0) };
    else item = { kind: "closed" };

    const last = items[items.length - 1];
    if (item.kind === "days" && last?.kind === "days") {
      // "Mon, Wed & Fri" → one group of days.
      last.days = [...new Set([...last.days, ...item.days])];
    } else if (item.kind === "times" && last?.kind === "times") {
      // "9:00 AM - 12:00 PM, 1:00 PM - 5:00 PM" → one group of split-shift ranges.
      last.ranges.push(...item.ranges);
      last.hadInvalid = last.hadInvalid || item.hadInvalid;
    } else {
      items.push(item);
    }
  }
  return items;
}

function normalizeRanges(ranges: DayHours[]): DayHours[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.openMin - b.openMin || a.closeMin - b.closeMin);
  const merged: DayHours[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.openMin <= prev.closeMin) {
      prev.closeMin = Math.max(prev.closeMin, cur.closeMin);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Best-effort read of a clinic's free-text hours, per weekday. Never throws.
 *
 * Handles "Mon–Sat, 9:00 AM – 5:00 PM", "Mon-Fri 9AM-5PM, Sat 9AM-12NN", "9am-6pm, Sunday closed",
 * "Closed on Sundays", "Tue–Sun 10-7", "Daily 8am-5pm", time-first text like "9-5 Mon-Sat",
 * and split shifts like "Mon-Fri 9:00 AM - 12:00 PM, 1:00 PM - 5:00 PM".
 */
export function parseClinicHours(text: string | null | undefined): ClinicHours {
  if (!text || !text.trim()) return DEFAULT_HOURS;
  if (/24\s*(?:hours|hrs|\/\s*7)/i.test(text)) {
    // Round-the-clock clinics still get a daytime grid — nobody books 3 AM skin visits.
    return build(
      Array.from({ length: 7 }, () => [{ openMin: 8 * 60, closeMin: 20 * 60 }]),
      true,
    );
  }

  const items = tokenize(text);
  // undefined = not mentioned, [] = closed.
  const rangesByDay: (DayHours[] | undefined)[] = Array(7).fill(undefined);
  let general: DayHours[] | null = null;
  let sawTime = false;
  let readTime = false;
  const openNoTime: number[] = [];

  const noteTime = (it: Item | undefined) => {
    if (it?.kind !== "times") return;
    sawTime = true;
    if (it.ranges.length > 0) readTime = true;
  };
  const assign = (days: number[], value: Item) => {
    for (const d of days) {
      if (value.kind === "closed") rangesByDay[d] = [];
      else if (value.kind === "times" && value.ranges.length > 0) {
        rangesByDay[d] = normalizeRanges(value.ranges);
      }
    }
  };

  for (let i = 0; i < items.length; i++) {
    const cur = items[i];
    const next = items[i + 1];
    const after = items[i + 2];
    noteTime(cur);
    if (cur.kind === "days" && next && next.kind !== "days") {
      // "Mon-Fri 9-5", "Mon-Fri 9-12, 1-5", "Sunday closed"
      noteTime(next);
      assign(cur.days, next);
      i++;
    } else if (
      next?.kind === "days" &&
      (cur.kind === "closed" ||
        (cur.kind === "times" && after?.kind !== "times" && after?.kind !== "closed"))
    ) {
      // "Closed on Sundays, 8am-6pm", "9-5 Mon-Sat"
      assign(next.days, cur);
      i++;
    } else if (cur.kind === "times") {
      // Hours for every day not named elsewhere ("9am-6pm, Sunday closed").
      if (cur.ranges.length > 0 && !general) general = normalizeRanges(cur.ranges);
    } else if (cur.kind === "days") {
      openNoTime.push(...cur.days);
    }
  }

  if (sawTime && !readTime) {
    // Times we couldn't make sense of ("11pm - 2am") — fall back, but keep the closed days.
    return build(
      rangesByDay.map((r) => (r && r.length === 0 ? [] : [DEFAULT_DAY])),
      false,
    );
  }

  const namedSomeDay =
    rangesByDay.some((r) => r !== undefined && r.length > 0) || openNoTime.length > 0;
  const resolved = rangesByDay.map((r, d) => {
    if (r !== undefined) return r;
    if (openNoTime.includes(d)) return general ?? [DEFAULT_DAY];
    // Days nobody mentioned: open on the general hours, or closed when the text lists specific
    // days ("Mon–Sat 9–5" → Sunday closed).
    if (general) return general;
    return namedSomeDay ? [] : [DEFAULT_DAY];
  });
  return build(resolved, readTime);
}

function build(rawRangesByDay: DayHours[][], parsed: boolean): ClinicHours {
  const rangesByDay = rawRangesByDay.map(normalizeRanges);
  const allOpen = rangesByDay.flat();
  if (allOpen.length === 0) return DEFAULT_HOURS;
  const byDay: (DayHours | null)[] = rangesByDay.map((ranges) =>
    ranges.length > 0
      ? { openMin: ranges[0].openMin, closeMin: ranges[ranges.length - 1].closeMin }
      : null,
  );
  return {
    openMin: Math.min(...allOpen.map((h) => h.openMin)),
    closeMin: Math.max(...allOpen.map((h) => h.closeMin)),
    byDay,
    rangesByDay,
    closedDays: rangesByDay.flatMap((ranges, d) => (ranges.length === 0 ? [d] : [])),
    parsed,
  };
}

/** Open shift ranges for `day`'s weekday; empty array when closed. */
export function rangesForDay(day: Date, hours: ClinicHours): DayHours[] {
  const ranges = hours.rangesByDay?.[day.getDay()];
  if (ranges) return ranges;
  const span = hours.byDay[day.getDay()];
  return span ? [span] : [];
}

/** The clinic's span on `day`'s weekday (earliest open to latest close), or null when closed. */
export function hoursForDay(day: Date, hours: ClinicHours): DayHours | null {
  return hours.byDay[day.getDay()] ?? null;
}

/** Human-readable opening hours for `day` (supports split shifts), or null when closed. */
export function formatDayRanges(day: Date, hours: ClinicHours): string | null {
  const ranges = rangesForDay(day, hours);
  if (ranges.length === 0) return null;
  return ranges.map((r) => `${formatMinutes(r.openMin)} – ${formatMinutes(r.closeMin)}`).join(", ");
}

/* ---------- Timezone helpers ---------- */

const dtfPartsCache = new Map<string, Intl.DateTimeFormat | null>();

function getTzPartsFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const key = timeZone.trim();
  if (!key) return null;
  if (dtfPartsCache.has(key)) return dtfPartsCache.get(key) ?? null;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: key,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    dtfPartsCache.set(key, fmt);
    return fmt;
  } catch {
    dtfPartsCache.set(key, null);
    return null;
  }
}

function tzWallAsUtcMs(ms: number, fmt: Intl.DateTimeFormat): number {
  const parts = fmt.formatToParts(new Date(ms));
  let y = 0;
  let m = 1;
  let d = 1;
  let h = 0;
  let min = 0;
  let s = 0;
  for (const p of parts) {
    const n = Number(p.value);
    if (p.type === "year") y = n;
    else if (p.type === "month") m = n;
    else if (p.type === "day") d = n;
    else if (p.type === "hour") h = n === 24 ? 0 : n;
    else if (p.type === "minute") min = n;
    else if (p.type === "second") s = n;
  }
  return Date.UTC(y, m - 1, d, h, min, s);
}

/** Construct the UTC instant for `(year, monthIndex, day, minutesFromMidnight)` in `timeZone`
 * (or the device's local timezone when `timeZone` is omitted/invalid). */
export function dateInTimeZone(
  year: number,
  monthIndex: number,
  day: number,
  minutesFromMidnight: number,
  timeZone?: string | null,
): Date {
  const hour = Math.floor(minutesFromMidnight / 60);
  const minute = minutesFromMidnight % 60;
  const fmt = timeZone ? getTzPartsFormatter(timeZone) : null;
  if (!fmt) {
    return new Date(year, monthIndex, day, hour, minute, 0, 0);
  }
  const targetUtc = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
  const pass1 = targetUtc - (tzWallAsUtcMs(targetUtc, fmt) - targetUtc);
  const pass2 = pass1 + (targetUtc - tzWallAsUtcMs(pass1, fmt));
  return new Date(pass2);
}

/** Minutes after midnight of `d` in `timeZone` (or local time when omitted). */
export function minutesInTimeZone(d: Date, timeZone?: string | null): number {
  const fmt = timeZone ? getTzPartsFormatter(timeZone) : null;
  if (!fmt) return d.getHours() * 60 + d.getMinutes();
  const parts = fmt.formatToParts(d);
  let h = 0;
  let min = 0;
  for (const p of parts) {
    if (p.type === "hour") h = Number(p.value) === 24 ? 0 : Number(p.value);
    else if (p.type === "minute") min = Number(p.value);
  }
  return h * 60 + min;
}

/** Local midnight of `d`. */
export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function isSameDay(a: Date, b: Date): boolean {
  return startOfDay(a).getTime() === startOfDay(b).getTime();
}

/** Every slot start for `day` within each of the clinic's open ranges that day (past times
 * included). Respects custom `slotMinutes` and optional IANA `timeZone`. */
export function slotsForDay(day: Date, hours: ClinicHours, opts: SlotOptions = {}): Date[] {
  const ranges = rangesForDay(day, hours);
  if (ranges.length === 0) return [];
  const slotMinutes = resolveSlotMinutes(opts.slotMinutes);
  const year = day.getFullYear();
  const monthIndex = day.getMonth();
  const dateNum = day.getDate();
  const out: Date[] = [];

  for (const range of ranges) {
    // Round the opening time up to the slot grid.
    const first = Math.ceil(range.openMin / slotMinutes) * slotMinutes;
    for (let min = first; min + slotMinutes <= range.closeMin; min += slotMinutes) {
      out.push(dateInTimeZone(year, monthIndex, dateNum, min, opts.timeZone));
    }
  }
  return out;
}

/** Slots on `day` that start after `now`. */
export function openSlotsForDay(
  day: Date,
  hours: ClinicHours,
  now: Date = new Date(),
  opts: SlotOptions = {},
): Date[] {
  return slotsForDay(day, hours, opts).filter((s) => s.getTime() > now.getTime());
}

/** The next `count` calendar days starting today. */
export function upcomingDays(count = BOOKING_WINDOW_DAYS, now: Date = new Date()): Date[] {
  const today = startOfDay(now);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(today);
    d.setDate(today.getDate() + i);
    return d;
  });
}

/** First day in the window that still has a bookable slot (falls back to tomorrow). */
export function firstOpenDay(
  hours: ClinicHours,
  now: Date = new Date(),
  opts: SlotOptions = {},
): Date {
  const days = upcomingDays(BOOKING_WINDOW_DAYS, now);
  return days.find((d) => openSlotsForDay(d, hours, now, opts).length > 0) ?? days[1];
}

/* ---------- The patient's own bookings ---------- */

/** The fields of an appointment row the own-conflict rules need. */
export type OwnBooking = {
  id: string;
  clinic_id: string;
  status: string;
  preferred_time: string | null;
  scheduled_at: string | null;
};

export type OwnConflict =
  /** A request at this clinic is still waiting on the doctor. */
  | { kind: "pending_here"; row: OwnBooking }
  /** Another of the patient's visits / requests sits within one slot of the picked time. */
  | { kind: "overlap"; row: OwnBooking; at: Date }
  | null;

const PENDING = new Set(["requested", "needs_reschedule"]);

/** The time an active booking holds: the confirmed time, else the requested one. Null when none. */
function heldTime(row: OwnBooking): Date | null {
  const iso =
    row.status === "scheduled"
      ? row.scheduled_at
      : PENDING.has(row.status)
        ? row.preferred_time
        : null;
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Upcoming times the patient already holds (their own confirmed visits and pending requests). */
export function ownBusyTimes(
  rows: OwnBooking[],
  now: Date = new Date(),
  excludeId?: string,
  slotMinutes: number = DEFAULT_SLOT_MINUTES,
): Date[] {
  const slotMs = resolveSlotMinutes(slotMinutes) * 60 * 1000;
  return rows
    .filter((r) => r.id !== excludeId)
    .map(heldTime)
    .filter((t): t is Date => t !== null && t.getTime() + slotMs > now.getTime());
}

/**
 * Mirrors the server rules (0018/0021 migrations): one pending request per clinic, and no two of
 * the patient's own visits / requests within one slot of each other. `excludeId` skips the row
 * being rescheduled.
 */
export function findOwnConflict(
  rows: OwnBooking[],
  clinicId: string,
  at: Date | null,
  opts: { now?: Date; excludeId?: string; slotMinutes?: number } = {},
): OwnConflict {
  const now = opts.now ?? new Date();
  const slotMs = resolveSlotMinutes(opts.slotMinutes) * 60 * 1000;
  const others = rows.filter((r) => r.id !== opts.excludeId);
  if (!opts.excludeId) {
    const pending = others.find((r) => r.clinic_id === clinicId && PENDING.has(r.status));
    if (pending) return { kind: "pending_here", row: pending };
  }
  if (!at) return null;
  for (const r of others) {
    const t = heldTime(r);
    if (!t || t.getTime() + slotMs <= now.getTime()) continue;
    if (Math.abs(t.getTime() - at.getTime()) < slotMs) return { kind: "overlap", row: r, at: t };
  }
  return null;
}

export const QUICK_TEST_OFFSET_MINUTES = 1;

/** Quick-test appointment slot set `QUICK_TEST_OFFSET_MINUTES` ahead of `now` (ms cleared). */
export function quickTestSlot(now: Date = new Date()): Date {
  const d = new Date(now.getTime() + QUICK_TEST_OFFSET_MINUTES * 60 * 1000);
  d.setMilliseconds(0);
  return d;
}

export function formatMinutes(min: number): string {
  const d = new Date(2000, 0, 1, Math.floor(min / 60), min % 60);
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

export function formatSlotTime(d: Date, timeZone?: string | null): string {
  const tz = timeZone?.trim();
  if (tz) {
    try {
      return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz });
    } catch {
      /* invalid timezone — fall back to device local */
    }
  }
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** "Thu, Nov 12" */
export function formatSlotDay(d: Date, timeZone?: string | null): string {
  const tz = timeZone?.trim();
  if (tz) {
    try {
      return d.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: tz,
      });
    } catch {
      /* invalid timezone — fall back to device local */
    }
  }
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}
