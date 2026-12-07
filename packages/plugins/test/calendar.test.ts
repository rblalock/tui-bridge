import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCalendarEventsForDay } from "../src/work/calendar.ts";

const SAMPLE_ICS = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:standup-1
SUMMARY:Weekly Standup
DTSTART:20261207T150000Z
DTEND:20261207T153000Z
RRULE:FREQ=WEEKLY;BYDAY=MO;INTERVAL=1
X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij
END:VEVENT
BEGIN:VEVENT
UID:biweekly-1
SUMMARY:Biweekly Sync
DTSTART:20261207T170000Z
DTEND:20261207T173000Z
RRULE:FREQ=WEEKLY;BYDAY=MO;INTERVAL=2
END:VEVENT
BEGIN:VEVENT
UID:exdate-1
SUMMARY:Skipped Daily
DTSTART:20261206T140000Z
DTEND:20261206T143000Z
RRULE:FREQ=DAILY
EXDATE:20261207T140000Z
END:VEVENT
BEGIN:VEVENT
UID:moved-1
SUMMARY:Design Review
DTSTART:20261207T180000Z
DTEND:20261207T183000Z
RRULE:FREQ=WEEKLY;BYDAY=MO
END:VEVENT
BEGIN:VEVENT
UID:moved-1
RECURRENCE-ID:20261207T180000Z
SUMMARY:Design Review (Rescheduled)
DTSTART:20261208T180000Z
DTEND:20261208T183000Z
END:VEVENT
BEGIN:VEVENT
UID:cancelled-1
SUMMARY:Cancelled Meeting
STATUS:CANCELLED
DTSTART:20261207T190000Z
DTEND:20261207T193000Z
END:VEVENT
BEGIN:VEVENT
UID:allday-span
SUMMARY:Offsite
DTSTART;VALUE=DATE:20261206
DTEND;VALUE=DATE:20261208
END:VEVENT
END:VCALENDAR
`;

describe("@tui-bridge/plugins Calendar (ICS)", () => {
  it("parses today and tomorrow events with EXDATE, RECURRENCE-ID, INTERVAL, CANCELLED, and multi-day all-day spans", () => {
    const mon = new Date(2026, 11, 7); // Mon Dec 7, 2026
    const tue = new Date(2026, 11, 8); // Tue Dec 8, 2026
    const nextMon = new Date(2026, 11, 14); // Mon Dec 14, 2026

    const monEvents = parseCalendarEventsForDay(SAMPLE_ICS, "Work", mon, true);
    const monTitles = monEvents.map((e) => e.summary);
    assert.ok(monTitles.includes("Offsite"));
    assert.ok(monTitles.includes("Weekly Standup"));
    assert.ok(monTitles.includes("Biweekly Sync"));
    // Excluded via EXDATE
    assert.ok(!monTitles.includes("Skipped Daily"));
    // Moved to Tuesday via RECURRENCE-ID
    assert.ok(!monTitles.includes("Design Review"));
    // Filtered via STATUS:CANCELLED
    assert.ok(!monTitles.includes("Cancelled Meeting"));
    assert.equal(monEvents.find((e) => e.summary === "Weekly Standup")?.joinUrl, "https://meet.google.com/abc-defg-hij");
    assert.equal(monEvents[0]?.isTomorrow, true);

    const tueEvents = parseCalendarEventsForDay(SAMPLE_ICS, "Work", tue, false);
    assert.ok(tueEvents.some((e) => e.summary === "Design Review (Rescheduled)"));
    assert.ok(!tueEvents.some((e) => e.summary === "Offsite")); // DTEND exclusive on Dec 8

    // INTERVAL=2 skips Dec 14
    const nextMonEvents = parseCalendarEventsForDay(SAMPLE_ICS, "Work", nextMon, false);
    assert.ok(nextMonEvents.some((e) => e.summary === "Weekly Standup"));
    assert.ok(!nextMonEvents.some((e) => e.summary === "Biweekly Sync"));
  });
});
