// The schedule is always a Shanghai civil date, even on a host using another zone.
export const dayMs = 86400000;
export const shanghaiDay = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
export const instant = (day, clock) => Date.parse(day + "T" + clock + ":00+08:00");
export function windowFor(day, settings) {
  const start = instant(day, settings.start);
  const end = instant(day, settings.end) + (settings.end < settings.start ? dayMs : 0);
  return { day, start, end };
}

export function currentWindow(now, settings) {
  const today = windowFor(shanghaiDay(now), settings);
  if (now < today.start) {
    const prev = windowFor(shanghaiDay(now - dayMs), settings);
    if (now < prev.end) return prev;
  }
  return now >= today.end ? windowFor(shanghaiDay(now + dayMs), settings) : today;
}

export function due(task, window) {
  const midnight = instant(window.day, "00:00");
  if (task.frequency === "weekly" && !task.days.includes(new Date(midnight + 8 * 3600000).getUTCDay()))
    return;
  if (
    task.frequency === "interval" &&
    ((midnight - instant(task.anchor, "00:00")) / dayMs) % task.interval !== 0
  )
    return;
  if (!task.time) return window.start;
  const at = instant(window.day, task.time);
  return at < window.start ? at + dayMs : at;
}

export function cities(ms) {
  return ["Asia/Shanghai", "America/Los_Angeles", "America/Toronto"].map((timeZone) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "shortOffset",
    }).formatToParts(ms);
    const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
    return {
      day: [p.year, p.month, p.day].join("-"),
      time: p.hour + ":" + p.minute,
      zone: p.timeZoneName.replace("GMT", "UTC"),
      week: new Intl.DateTimeFormat("zh-CN", { timeZone, weekday: "short" }).format(ms),
    };
  });
}
