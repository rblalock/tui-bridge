import {
  definePlugin,
  openExternalUrl,
  type WorkItem,
  type WorkLane,
} from "@tui-bridge/sdk";

interface CalendarSource {
  label: string;
  ics: string;
}

export interface ParsedCalendarEvent {
  uid: string;
  summary: string;
  start: Date;
  end: Date | null;
  allDay: boolean;
  location: string;
  description: string;
  joinUrl: string;
  label: string;
  isTomorrow?: boolean;
}

interface RawVEvent {
  uid: string;
  summary: string;
  location: string;
  description: string;
  xconf: string;
  rrule: string;
  cancelled: boolean;
  dtStart: ParsedIcsDate | null;
  dtEnd: ParsedIcsDate | null;
  recurrenceId: ParsedIcsDate | null;
  exdates: ParsedIcsDate[];
}

interface ParsedIcsDate {
  date: Date;
  allDay: boolean;
}

const CONF_RE =
  /https:\/\/(?:meet\.google\.com|zoom\.us|us\d+web\.zoom\.us|teams\.microsoft\.com|hangouts\.google\.com)\/[^\s<>)"']+/i;
const DOW_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const DAY_LABELS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;

function unfoldIcs(raw: string): string[] {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

function unescapeIcs(s: string): string {
  return s.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

function parseFieldLine(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = head.split(";");
  const name = (parts[0] || "").trim().toUpperCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i]!.indexOf("=");
    if (eq > 0) {
      const k = parts[i]!.slice(0, eq).trim().toUpperCase();
      const v = parts[i]!.slice(eq + 1).trim().replace(/^"|"$/g, "");
      params[k] = v;
    }
  }
  return { name, params, value };
}

/**
 * Converts a wall-clock datetime in a named IANA timezone (`TZID=America/Chicago`, etc.)
 * into an exact JS Date (UTC epoch) using built-in `Intl.DateTimeFormat` with zero deps.
 */
function zonedWallClockToDate(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  tzid: string,
): Date {
  try {
    const guessUtc = Date.UTC(y, mo - 1, d, h, mi, s);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const partsToUtc = (ms: number): number => {
      const map: Record<string, number> = {};
      for (const p of fmt.formatToParts(new Date(ms))) {
        if (p.type !== "literal") map[p.type] = Number(p.value);
      }
      return Date.UTC(
        map["year"] ?? y,
        (map["month"] ?? mo) - 1,
        map["day"] ?? d,
        (map["hour"] ?? h) % 24,
        map["minute"] ?? mi,
        map["second"] ?? s,
      );
    };
    const firstDiff = partsToUtc(guessUtc) - guessUtc;
    const adjusted = guessUtc - firstDiff;
    const secondDiff = partsToUtc(adjusted) - adjusted;
    return new Date(guessUtc - secondDiff);
  } catch {
    // Unknown TZID: fall back to local machine time
    return new Date(y, mo - 1, d, h, mi, s);
  }
}

function parseIcsDate(value: string, params: Record<string, string> = {}): ParsedIcsDate | null {
  const clean = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly || params["VALUE"] === "DATE") {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(clean);
    if (!m) return null;
    return {
      date: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])),
      allDay: true,
    };
  }
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(clean);
  if (!dt) return null;
  const [, y, mo, d, h, mi, s, z] = dt;
  if (z) {
    return {
      date: new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))),
      allDay: false,
    };
  }
  const tzid = params["TZID"]?.split(/\s+/)[0];
  if (tzid) {
    return {
      date: zonedWallClockToDate(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s), tzid),
      allDay: false,
    };
  }
  return {
    date: new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)),
    allDay: false,
  };
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

function diffDays(a: Date, b: Date): number {
  const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((utcA - utcB) / 86_400_000);
}

function formatHHMM(d: Date): string {
  const h = d.getHours();
  const m = d.getMinutes();
  const ap = h >= 12 ? "p" : "a";
  const h12 = h % 12 || 12;
  return m === 0 ? `${h12}${ap}` : `${h12}:${String(m).padStart(2, "0")}${ap}`;
}

function parseVEvents(icsText: string): RawVEvent[] {
  const lines = unfoldIcs(icsText);
  const out: RawVEvent[] = [];
  let cur: RawVEvent | null = null;

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      cur = {
        uid: "",
        summary: "",
        location: "",
        description: "",
        xconf: "",
        rrule: "",
        cancelled: false,
        dtStart: null,
        dtEnd: null,
        recurrenceId: null,
        exdates: [],
      };
      continue;
    }
    if (!cur) continue;
    if (line === "END:VEVENT") {
      out.push(cur);
      cur = null;
      continue;
    }
    const field = parseFieldLine(line);
    if (!field) continue;
    switch (field.name) {
      case "UID":
        cur.uid = field.value.trim();
        break;
      case "SUMMARY":
        cur.summary = unescapeIcs(field.value);
        break;
      case "LOCATION":
        cur.location = unescapeIcs(field.value);
        break;
      case "DESCRIPTION":
        cur.description = unescapeIcs(field.value);
        break;
      case "X-GOOGLE-CONFERENCE":
      case "CONFERENCE":
        if (!cur.xconf) cur.xconf = field.value.trim();
        break;
      case "RRULE":
        cur.rrule = field.value.trim();
        break;
      case "STATUS":
        cur.cancelled = field.value.trim().toUpperCase() === "CANCELLED";
        break;
      case "DTSTART":
        cur.dtStart = parseIcsDate(field.value, field.params);
        break;
      case "DTEND":
        cur.dtEnd = parseIcsDate(field.value, field.params);
        break;
      case "RECURRENCE-ID":
        cur.recurrenceId = parseIcsDate(field.value, field.params);
        break;
      case "EXDATE":
        for (const token of field.value.split(",")) {
          const parsed = parseIcsDate(token, field.params);
          if (parsed) cur.exdates.push(parsed);
        }
        break;
    }
  }
  return out;
}

function rruleHitsDay(startDay: Date, targetDay: Date, rruleRaw: string, exdateKeys: Set<string>): boolean {
  const tKey = dayKey(targetDay);
  if (exdateKeys.has(tKey)) return false;
  if (diffDays(targetDay, startDay) < 0) return false;

  const parts: Record<string, string> = {};
  for (const seg of rruleRaw.split(";")) {
    const eq = seg.indexOf("=");
    if (eq > 0) parts[seg.slice(0, eq).trim().toUpperCase()] = seg.slice(eq + 1).trim();
  }

  const freq = (parts["FREQ"] || "").toUpperCase();
  const interval = Math.max(1, Number.parseInt(parts["INTERVAL"] || "1", 10) || 1);
  const count = Math.max(0, Number.parseInt(parts["COUNT"] || "0", 10) || 0);

  if (parts["UNTIL"]) {
    const until = parseIcsDate(parts["UNTIL"]);
    if (until && diffDays(targetDay, startOfDay(until.date)) > 0) return false;
  }

  const byDayIndices: number[] = [];
  if (parts["BYDAY"]) {
    for (const rawTok of parts["BYDAY"].split(",")) {
      const code = rawTok.trim().toUpperCase().replace(/^[+-]?\d+/, "");
      const idx = DOW_CODES.indexOf(code as (typeof DOW_CODES)[number]);
      if (idx >= 0) byDayIndices.push(idx);
    }
  }

  const matches = (cand: Date): boolean => {
    if (exdateKeys.has(dayKey(cand))) return false;
    const daysSince = diffDays(cand, startDay);
    if (daysSince < 0) return false;
    if (freq === "DAILY") {
      return daysSince % interval === 0;
    }
    if (freq === "WEEKLY") {
      const allowed = byDayIndices.length > 0 ? byDayIndices : [startDay.getDay()];
      if (!allowed.includes(cand.getDay())) return false;
      const startWeek = addDays(startDay, -startDay.getDay());
      const candWeek = addDays(cand, -cand.getDay());
      const weeks = Math.round(diffDays(candWeek, startWeek) / 7);
      return weeks >= 0 && weeks % interval === 0;
    }
    if (freq === "MONTHLY") {
      if (cand.getDate() !== startDay.getDate()) return false;
      const months = (cand.getFullYear() - startDay.getFullYear()) * 12 + (cand.getMonth() - startDay.getMonth());
      return months >= 0 && months % interval === 0;
    }
    if (freq === "YEARLY") {
      if (cand.getMonth() !== startDay.getMonth() || cand.getDate() !== startDay.getDate()) return false;
      const years = cand.getFullYear() - startDay.getFullYear();
      return years >= 0 && years % interval === 0;
    }
    return daysSince === 0;
  };

  if (!matches(targetDay)) return false;
  if (count <= 0) return true;

  // Bounded COUNT check (cap scan at ~10 years to avoid pathological rules)
  const totalDays = diffDays(targetDay, startDay);
  if (totalDays > 3660) return false;
  let hits = 0;
  for (let offset = 0; offset <= totalDays && hits <= count; offset++) {
    const cursor = addDays(startDay, offset);
    if (matches(cursor)) {
      hits++;
      if (offset === totalDays) return hits <= count;
    }
  }
  return false;
}

function eventOccursOnDay(ev: RawVEvent, targetDay: Date): boolean {
  if (!ev.dtStart) return false;
  const startD = startOfDay(ev.dtStart.date);
  if (ev.rrule) {
    const exKeys = new Set(ev.exdates.map((x) => dayKey(x.date)));
    return rruleHitsDay(startD, targetDay, ev.rrule, exKeys);
  }
  if (ev.dtStart.allDay) {
    const endD = ev.dtEnd ? startOfDay(ev.dtEnd.date) : addDays(startD, 1);
    return diffDays(targetDay, startD) >= 0 && diffDays(targetDay, endD) < 0;
  }
  const dayStartMs = targetDay.getTime();
  const dayEndMs = addDays(targetDay, 1).getTime();
  const startMs = ev.dtStart.date.getTime();
  const endMs = ev.dtEnd ? ev.dtEnd.date.getTime() : startMs + 3600_000;
  return startMs < dayEndMs && endMs > dayStartMs;
}

function materializeEvent(ev: RawVEvent, label: string, targetDay: Date, isTomorrow: boolean): ParsedCalendarEvent {
  const dtStart = ev.dtStart!;
  const dtEnd = ev.dtEnd;
  const start = dtStart.allDay
    ? new Date(targetDay.getFullYear(), targetDay.getMonth(), targetDay.getDate())
    : new Date(
        targetDay.getFullYear(),
        targetDay.getMonth(),
        targetDay.getDate(),
        dtStart.date.getHours(),
        dtStart.date.getMinutes(),
      );
  let end: Date | null = null;
  if (dtEnd && !dtStart.allDay) {
    const durMs = Math.max(0, dtEnd.date.getTime() - dtStart.date.getTime());
    end = new Date(start.getTime() + durMs);
  }
  const joinMatch = CONF_RE.exec(ev.xconf) || CONF_RE.exec(ev.location) || CONF_RE.exec(ev.description);
  return {
    uid: ev.uid || ev.summary || "event",
    summary: ev.summary.trim() || "Event",
    start,
    end,
    allDay: dtStart.allDay,
    location: ev.location.trim(),
    description: ev.description.trim(),
    joinUrl: joinMatch ? joinMatch[0] : "",
    label,
    isTomorrow,
  };
}

export function parseCalendarEventsForDay(
  icsText: string,
  label: string,
  targetDay: Date,
  isTomorrow = false,
): ParsedCalendarEvent[] {
  const day = startOfDay(targetDay);
  const tKey = dayKey(day);
  const rawEvents = parseVEvents(icsText);

  const masters = rawEvents.filter((e) => Boolean(e.rrule) && !e.recurrenceId);
  const singles = rawEvents.filter((e) => !e.rrule && !e.recurrenceId);
  const exceptions = rawEvents.filter((e) => Boolean(e.recurrenceId));

  // Track overridden occurrences per UID (and fallback day key when UID is absent)
  const overriddenByUid = new Set<string>();
  for (const ex of exceptions) {
    if (!ex.recurrenceId) continue;
    overriddenByUid.add(`${ex.uid}::${dayKey(ex.recurrenceId.date)}`);
  }

  const events: ParsedCalendarEvent[] = [];
  for (const ev of singles) {
    if (ev.cancelled || !eventOccursOnDay(ev, day)) continue;
    events.push(materializeEvent(ev, label, day, isTomorrow));
  }
  for (const ev of masters) {
    if (ev.cancelled) continue;
    if (overriddenByUid.has(`${ev.uid}::${tKey}`)) continue;
    if (!eventOccursOnDay(ev, day)) continue;
    events.push(materializeEvent(ev, label, day, isTomorrow));
  }
  for (const ev of exceptions) {
    if (ev.cancelled || !ev.dtStart) continue;
    if (!eventOccursOnDay(ev, day)) continue;
    events.push(materializeEvent(ev, label, day, isTomorrow));
  }

  events.sort((a, b) => {
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    return a.start.getTime() - b.start.getTime() || a.summary.localeCompare(b.summary);
  });
  return events;
}

function dayCalendarUrl(d: Date): string {
  return `https://calendar.google.com/calendar/u/0/r/day/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export const calendarPlugin = definePlugin({
  id: "work-calendar",
  name: "Calendar (ICS)",
  version: "0.2.0",
  description: "Today's and tomorrow's merged schedule from Google/iCal secret ICS feeds with conference join links",
  kind: "work-source",
  scope: "account",
  pollIntervalMs: 60_000,
  configHint: "Add [[calendar]] entries with label and ics URL in ~/.config/tui-bridge/config.toml",

  async collect(ctx) {
    const rawList = Array.isArray(ctx.config["calendars"]) ? ctx.config["calendars"] : [];
    const calendars: CalendarSource[] = rawList
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
      .map((c) => ({
        label: String(c["label"] || "Calendar"),
        ics: String(c["ics"] || "").trim(),
      }))
      .filter((c) => c.ics.startsWith("http"));

    const now = new Date(ctx.nowMs());
    const today = startOfDay(now);
    const tomorrow = addDays(today, 1);
    const todayUrl = dayCalendarUrl(today);
    const tomorrowUrl = dayCalendarUrl(tomorrow);
    const todayLabel = `${DAY_LABELS[today.getDay()]} ${today.getDate()}`;
    const tomorrowDayShort = DAY_LABELS[tomorrow.getDay()]!;

    if (calendars.length === 0) {
      const lane: WorkLane = {
        id: "calendar",
        pluginId: "work-calendar",
        title: "CALENDAR",
        subtitle: todayLabel,
        priority: 10,
        items: [],
        emptyHint: "Add [[calendar]] ICS URLs in config.toml",
        fallbackUrl: todayUrl,
        collapsible: true,
      };
      return { workLanes: [lane] };
    }

    const todayEvents: ParsedCalendarEvent[] = [];
    const tomorrowEvents: ParsedCalendarEvent[] = [];
    const errors: string[] = [];

    await Promise.all(
      calendars.map(async (cal) => {
        try {
          const resp = await fetch(cal.ics, { signal: AbortSignal.timeout(8000) });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const text = await resp.text();
          todayEvents.push(...parseCalendarEventsForDay(text, cal.label, today, false));
          tomorrowEvents.push(...parseCalendarEventsForDay(text, cal.label, tomorrow, true));
        } catch (err) {
          errors.push(`${cal.label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    const sortEvents = (list: ParsedCalendarEvent[]) =>
      list.sort((a, b) => {
        if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
        return a.start.getTime() - b.start.getTime() || a.summary.localeCompare(b.summary);
      });
    sortEvents(todayEvents);
    sortEvents(tomorrowEvents);

    const toWorkItem = (ev: ParsedCalendarEvent, idx: number): WorkItem => {
      const startMs = ev.start.getTime();
      const endMs = ev.end ? ev.end.getTime() : startMs + 3600_000;
      const isTomorrow = Boolean(ev.isTomorrow);
      const isNow = !isTomorrow && !ev.allDay && ctx.nowMs() >= startMs && ctx.nowMs() <= endMs;
      const soon = !isTomorrow && !ev.allDay && startMs > ctx.nowMs() && startMs - ctx.nowMs() <= 15 * 60_000;
      const past = !isTomorrow && !ev.allDay && ctx.nowMs() > endMs;
      const timeStr = ev.allDay
        ? "ALL DAY"
        : ev.end
          ? `${formatHHMM(ev.start)}–${formatHHMM(ev.end)}`
          : formatHHMM(ev.start);
      const targetUrl = isTomorrow ? tomorrowUrl : todayUrl;

      return {
        id: `cal:${isTomorrow ? "tmr" : "tod"}:${idx}:${ev.uid}`,
        title: ev.summary,
        meta: isTomorrow ? `${tomorrowDayShort} ${timeStr} · ${ev.label}` : `${timeStr} · ${ev.label}`,
        detail: ev.location || undefined,
        url: targetUrl,
        joinUrl: ev.joinUrl || undefined,
        badge: isNow ? "NOW" : soon ? "SOON" : isTomorrow ? "TMR" : undefined,
        tone: isNow ? "accent" : soon ? "warn" : isTomorrow || past ? "muted" : "normal",
        attention: isNow || soon,
        actions: [
          ...(ev.joinUrl
            ? [
                {
                  id: "open",
                  pluginId: "work-calendar",
                  label: "Join Call",
                  args: { url: ev.joinUrl },
                  mutating: true,
                },
              ]
            : []),
          {
            id: "open",
            pluginId: "work-calendar",
            label: "Open in Calendar",
            args: { url: targetUrl },
            mutating: true,
          },
        ],
      };
    };

    const items: WorkItem[] = [
      ...todayEvents.map((ev, i) => toWorkItem(ev, i)),
      ...tomorrowEvents.map((ev, i) => toWorkItem(ev, i)),
    ];

    const subtitle =
      tomorrowEvents.length > 0
        ? todayEvents.length === 0
          ? `${todayLabel} → ${tomorrowDayShort} ${tomorrow.getDate()}`
          : `${todayLabel} · +${tomorrowEvents.length} TMR`
        : todayLabel;

    const lane: WorkLane = {
      id: "calendar",
      pluginId: "work-calendar",
      title: "CALENDAR",
      subtitle,
      priority: 10,
      items,
      emptyHint: "Clear today & tomorrow",
      fallbackUrl: todayEvents.length === 0 && tomorrowEvents.length > 0 ? tomorrowUrl : todayUrl,
      error: errors.length > 0 && items.length === 0 ? errors.join(" · ") : undefined,
      collapsible: true,
    };

    return { workLanes: [lane] };
  },

  actions: {
    open: {
      id: "open",
      description: "Open a calendar or meeting URL in the browser",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || ""));
      },
    },
  },
});
