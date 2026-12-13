import type { AvailabilityRule } from "./model.ts";
import { dateOnly, fail, integer, object } from "./validation.ts";
export const TICK = 5 * 60_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string) {
  if (!formatters.has(zone))
    formatters.set(
      zone,
      new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZoneName: "shortOffset",
      }),
    );
  return formatters.get(zone)!;
}
export interface OffsetSegment {
  start: number;
  end: number;
  offsetMin: number;
  offsetLabel: string;
}
export interface ZoneTimeline {
  zone: string;
  start: number;
  end: number;
  segments: OffsetSegment[];
}
function offsetInfo(ms: number, zone: string) {
  let year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0,
    offsetLabel = "";
  for (const part of formatter(zone).formatToParts(ms)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "timeZoneName") offsetLabel = part.value;
  }
  const localMs = Date.UTC(year, month - 1, day, hour, minute);
  const baseMs = Math.floor(ms / 60000) * 60000;
  return {
    offsetMin: Math.round((localMs - baseMs) / 60000),
    offsetLabel,
  };
}
export function buildZoneTimeline(
  start: number,
  end: number,
  zone: string,
): ZoneTimeline {
  const rangeStart = Math.floor(start / TICK) * TICK;
  const rangeEnd = Math.max(rangeStart + TICK, Math.ceil(end / TICK) * TICK);
  const segments: OffsetSegment[] = [];
  const pushSegment = (
    segStart: number,
    segEnd: number,
    info: { offsetMin: number; offsetLabel: string },
  ) => {
    if (segEnd <= segStart) return;
    const prev = segments[segments.length - 1];
    if (
      prev &&
      prev.end === segStart &&
      prev.offsetMin === info.offsetMin &&
      prev.offsetLabel === info.offsetLabel
    ) {
      prev.end = segEnd;
    } else {
      segments.push({
        start: segStart,
        end: segEnd,
        offsetMin: info.offsetMin,
        offsetLabel: info.offsetLabel,
      });
    }
  };
  const STEP = 12 * 3600000;
  let curStart = rangeStart;
  let infoA = offsetInfo(curStart, zone);
  while (curStart < rangeEnd) {
    const curEnd = Math.min(curStart + STEP, rangeEnd);
    const infoB = offsetInfo(curEnd, zone);
    if (
      infoA.offsetMin === infoB.offsetMin &&
      infoA.offsetLabel === infoB.offsetLabel
    ) {
      pushSegment(curStart, curEnd, infoA);
    } else {
      let lo = Math.floor(curStart / TICK);
      let hi = Math.ceil(curEnd / TICK);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        const infoM = offsetInfo(mid * TICK, zone);
        if (
          infoM.offsetMin === infoA.offsetMin &&
          infoM.offsetLabel === infoA.offsetLabel
        )
          lo = mid;
        else hi = mid;
      }
      const split = hi * TICK;
      const infoSplit = offsetInfo(split, zone);
      pushSegment(curStart, split, infoA);
      pushSegment(split, curEnd, infoSplit);
    }
    curStart = curEnd;
    infoA = infoB;
  }
  return { zone, start: rangeStart, end: rangeEnd, segments };
}
function segmentAt(
  timeline: ZoneTimeline,
  ms: number,
): OffsetSegment | undefined {
  for (const seg of timeline.segments) {
    if (ms >= seg.start && ms < seg.end) return seg;
  }
  return undefined;
}
export function localPartsAt(timeline: ZoneTimeline, ms: number) {
  const seg = segmentAt(timeline, ms);
  if (!seg) {
    const p = localTime(ms, timeline.zone);
    return {
      dayNum: Math.floor(Date.parse(`${p.date}T00:00:00Z`) / 86400000),
      minute: p.minute,
      weekday: p.weekday,
      label: p.label,
      offset: p.offset,
    };
  }
  const totalMin = Math.floor((ms + seg.offsetMin * 60000) / 60000);
  const dayNum = Math.floor(totalMin / 1440);
  const minute = totalMin - dayNum * 1440;
  const weekday = (((dayNum + 4) % 7) + 7) % 7;
  const hour = Math.floor(minute / 60);
  const min = minute % 60;
  return {
    dayNum,
    minute,
    weekday,
    label: `${hour < 10 ? "0" : ""}${hour}:${min < 10 ? "0" : ""}${min}`,
    offset: seg.offsetLabel,
  };
}
export function localTime(ms: number, zone: string) {
  const p = Object.fromEntries(
    formatter(zone)
      .formatToParts(ms)
      .map((x) => [x.type, x.value]),
  );
  const date = `${p.year}-${p.month}-${p.day}`;
  return {
    date,
    minute: Number(p.hour) * 60 + Number(p.minute),
    weekday: new Date(`${date}T12:00:00Z`).getUTCDay(),
    label: `${p.hour}:${p.minute}`,
    offset: p.timeZoneName,
  };
}
export function utcCandidates(
  date: string,
  zone: string,
  interval = 15,
  timeline?: ZoneTimeline,
): number[] {
  dateOnly(date);
  const midnight = Date.parse(`${date}T00:00:00Z`),
    rangeStart = midnight - 14 * 3600000,
    rangeEnd = midnight + 38 * 3600000,
    targetDayNum = Math.floor(midnight / 86400000),
    out: number[] = [];
  const tl =
    timeline &&
    timeline.zone === zone &&
    timeline.start <= rangeStart &&
    timeline.end >= rangeEnd
      ? timeline
      : buildZoneTimeline(rangeStart, rangeEnd, zone);
  // Enumerating UTC instants preserves both repeated DST hours and skips nonexistent times.
  let segIdx = 0;
  const segs = tl.segments;
  for (let ms = rangeStart; ms < rangeEnd; ms += TICK) {
    while (segIdx + 1 < segs.length && ms >= segs[segIdx].end) segIdx++;
    const seg = segs[segIdx];
    const totalMin = Math.floor((ms + seg.offsetMin * 60000) / 60000);
    const dayNum = Math.floor(totalMin / 1440);
    if (dayNum === targetDayNum) {
      const minute = totalMin - dayNum * 1440;
      if (minute % interval === 0) out.push(ms);
    }
  }
  return out;
}
export function scheduleContains(
  schedule: AvailabilityRule[],
  start: number,
  end: number,
  zone: string,
  timeline?: ZoneTimeline,
) {
  if (end <= start) return true;
  if (!schedule.length) return false;
  const tl =
    timeline &&
    timeline.zone === zone &&
    timeline.start <= start &&
    timeline.end >= end
      ? timeline
      : buildZoneTimeline(start, end, zone);
  let segIdx = 0;
  const segs = tl.segments;
  for (let t = start; t < end; t += TICK) {
    while (segIdx + 1 < segs.length && t >= segs[segIdx].end) segIdx++;
    const seg = segs[segIdx];
    const totalMin = Math.floor((t + seg.offsetMin * 60000) / 60000);
    const dayNum = Math.floor(totalMin / 1440);
    const minute = totalMin - dayNum * 1440;
    const weekday = (((dayNum + 4) % 7) + 7) % 7;
    if (
      !schedule.some(
        (r) =>
          r.weekday === weekday &&
          minute >= r.start &&
          minute + 5 <= r.end,
      )
    )
      return false;
  }
  return true;
}
export function validateSchedule(value: unknown): AvailabilityRule[] {
  if (!Array.isArray(value) || value.length > 28)
    fail(
      422,
      "INVALID_SCHEDULE",
      "Use at most four working intervals per day.",
    );
  const rows = value.map((v) => {
    const r = object(v);
    return {
      weekday: integer(r.weekday, "Weekday", 0, 6),
      start: integer(r.start, "Start minute", 0, 1435),
      end: integer(r.end, "End minute", 5, 1440),
    };
  });
  for (const [i, r] of rows.entries())
    if (
      r.start >= r.end ||
      r.start % 5 ||
      r.end % 5 ||
      rows.some(
        (x, j) =>
          j !== i &&
          x.weekday === r.weekday &&
          x.start < r.end &&
          x.end > r.start,
      )
    )
      fail(
        422,
        "INVALID_SCHEDULE",
        "Working intervals must not overlap and must use five-minute increments.",
      );
  return rows;
}
export const weekSchedule = (
  start = 9 * 60,
  end = 17 * 60,
): AvailabilityRule[] =>
  [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start, end }));
