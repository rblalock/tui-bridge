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

interface ParsedEvent {
  summary: string;
  start: Date;
  end: Date | null;
  allDay: boolean;
  location: string;
  description: string;
  joinUrl: string;
  label: string;
}

const CONF_RE = /https:\/\/(?:meet\.google\.com|zoom\.us|us\d+web\.zoom\.us|teams\.microsoft\.com|hangouts\.google\.com)\/[^\s<>)"']+/i;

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

function parseIcsDate(value: string): { date: Date; allDay: boolean } | null {
  const clean = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly) {
    return {
      date: new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])),
      allDay: true,
    };
  }
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(clean);
  if (dt) {
    const [, y, mo, d, h, mi, s, z] = dt;
    const date = z
      ? new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)))
      : new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return { date, allDay: false };
  }
  return null;
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatHHMM(d: Date): string {
  const h = d.getHours();
  const m = d.getMinutes();
  const ap = h >= 12 ? "p" : "a";
  const h12 = h % 12 || 12;
  return m === 0 ? `${h12}${ap}` : `${h12}:${String(m).padStart(2, "0")}${ap}`;
}

function parseEventsForDay(icsText: string, label: string, targetDay: Date): ParsedEvent[] {
  const lines = unfoldIcs(icsText);
  const events: ParsedEvent[] = [];
  let inEvent = false;
  let fields: Record<string, string> = {};

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      inEvent = true;
      fields = {};
      continue;
    }
    if (line === "END:VEVENT") {
      inEvent = false;
      const dtStart = parseIcsDate(fields["DTSTART"] || "");
      if (!dtStart) continue;
      const dtEnd = fields["DTEND"] ? parseIcsDate(fields["DTEND"]!) : null;
      const rrule = fields["RRULE"] || "";

      let hits = sameDay(dtStart.date, targetDay);
      if (!hits && rrule) {
        // Basic WEEKLY / DAILY recurrence support for recurring standups/blocks
        const freq = /FREQ=([A-Z]+)/.exec(rrule)?.[1];
        const untilRaw = /UNTIL=([0-9TZ]+)/.exec(rrule)?.[1];
        const until = untilRaw ? parseIcsDate(untilRaw)?.date : null;
        if (targetDay >= dtStart.date && (!until || targetDay <= until)) {
          if (freq === "DAILY") {
            hits = true;
          } else if (freq === "WEEKLY") {
            const byDay = /BYDAY=([A-Z,]+)/.exec(rrule)?.[1];
            const dowMap = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
            const todayCode = dowMap[targetDay.getDay()]!;
            hits = byDay ? byDay.split(",").includes(todayCode) : dtStart.date.getDay() === targetDay.getDay();
          }
        }
      }
      if (!hits) continue;

      const start = new Date(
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

      const loc = unescapeIcs(fields["LOCATION"] || "");
      const desc = unescapeIcs(fields["DESCRIPTION"] || "");
      const xConf = fields["X-GOOGLE-CONFERENCE"] || fields["CONFERENCE"] || "";
      const joinMatch = CONF_RE.exec(xConf) || CONF_RE.exec(loc) || CONF_RE.exec(desc);

      events.push({
        summary: unescapeIcs(fields["SUMMARY"] || "Event"),
        start,
        end,
        allDay: dtStart.allDay,
        location: loc,
        description: desc,
        joinUrl: joinMatch ? joinMatch[0] : "",
        label,
      });
      continue;
    }
    if (!inEvent) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const keyPart = line.slice(0, colon);
    const val = line.slice(colon + 1);
    const name = keyPart.split(";")[0]!.toUpperCase();
    fields[name] = val;
  }

  return events;
}

export const calendarPlugin = definePlugin({
  id: "work-calendar",
  name: "Calendar (ICS)",
  version: "0.1.0",
  description: "Today's merged schedule from Google/iCal secret ICS feeds with conference join links",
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
    const dayUrl = `https://calendar.google.com/calendar/u/0/r/day/${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()}`;
    const days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
    const subtitle = `${days[now.getDay()]} ${now.getDate()}`;

    if (calendars.length === 0) {
      const lane: WorkLane = {
        id: "calendar",
        pluginId: "work-calendar",
        title: "CALENDAR",
        subtitle,
        priority: 10,
        items: [],
        emptyHint: "Add [[calendar]] ICS URLs in config.toml",
        fallbackUrl: dayUrl,
        collapsible: true,
      };
      return { workLanes: [lane] };
    }

    const allEvents: ParsedEvent[] = [];
    const errors: string[] = [];

    await Promise.all(
      calendars.map(async (cal) => {
        try {
          const resp = await fetch(cal.ics, { signal: AbortSignal.timeout(8000) });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const text = await resp.text();
          allEvents.push(...parseEventsForDay(text, cal.label, now));
        } catch (err) {
          errors.push(`${cal.label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    allEvents.sort((a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      return a.start.getTime() - b.start.getTime();
    });

    const items: WorkItem[] = allEvents.map((ev, idx) => {
      const startMs = ev.start.getTime();
      const endMs = ev.end ? ev.end.getTime() : startMs + 3600_000;
      const isNow = !ev.allDay && ctx.nowMs() >= startMs && ctx.nowMs() <= endMs;
      const soon = !ev.allDay && startMs > ctx.nowMs() && startMs - ctx.nowMs() <= 15 * 60_000;
      const timeStr = ev.allDay
        ? "ALL DAY"
        : ev.end
          ? `${formatHHMM(ev.start)}–${formatHHMM(ev.end)}`
          : formatHHMM(ev.start);

      return {
        id: `cal:${idx}:${ev.summary}`,
        title: ev.summary,
        meta: `${timeStr} · ${ev.label}`,
        detail: ev.location || undefined,
        url: dayUrl,
        joinUrl: ev.joinUrl || undefined,
        badge: isNow ? "NOW" : soon ? "SOON" : undefined,
        tone: isNow ? "accent" : soon ? "warn" : "normal",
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
            args: { url: dayUrl },
            mutating: true,
          },
        ],
      };
    });

    const lane: WorkLane = {
      id: "calendar",
      pluginId: "work-calendar",
      title: "CALENDAR",
      subtitle,
      priority: 10,
      items,
      emptyHint: "Clear today",
      fallbackUrl: dayUrl,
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
