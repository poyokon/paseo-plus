const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

function parseField(field: string, min: number, max: number) {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) return;
    const [, range, stride] = match;
    const [start, end = start] = range === "*" ? [min, max] : range.split("-").map(Number);
    const step = stride ? Number(stride) : 1;
    if (start < min || end > max || end < start || step < 1 ||
        (stride && range !== "*" && !range.includes("-"))) return;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

export function parseBotCron(expression: string) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== ranges.length) return;
  const [minutes, hours, dates, months, weekdays] = ranges.map(([min, max], index) =>
    parseField(fields[index], min, max));
  if (!minutes || !hours || !dates || !months || !weekdays) return;
  if (weekdays.delete(7)) weekdays.add(0);
  return { minutes, hours, dates, months, weekdays, anyDate: dates.size === 31, anyWeekday: weekdays.size === 7 };
}

export function nextBotCron(expression: string, after: number): number | undefined {
  const rule = parseBotCron(expression);
  if (!rule) return;
  const date = new Date(Math.floor(after / 60_000) * 60_000 + 60_000);
  const deadline = new Date(after);
  deadline.setUTCFullYear(deadline.getUTCFullYear() + 8);
  const hours = [...rule.hours].sort((a, b) => a - b);
  const minutes = [...rule.minutes].sort((a, b) => a - b);
  while (date <= deadline) {
    const dayOfMonth = rule.dates.has(date.getUTCDate());
    const dayOfWeek = rule.weekdays.has(date.getUTCDay());
    const matchesDay = rule.anyDate || rule.anyWeekday ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek;
    if (matchesDay && rule.months.has(date.getUTCMonth() + 1)) {
      for (const hour of hours) {
        for (const minute of minutes) {
          if (hour * 60 + minute >= date.getUTCHours() * 60 + date.getUTCMinutes()) {
            date.setUTCHours(hour, minute, 0, 0);
            return date.valueOf();
          }
        }
      }
    }
    date.setUTCDate(date.getUTCDate() + 1);
    date.setUTCHours(0, 0, 0, 0);
  }
}
