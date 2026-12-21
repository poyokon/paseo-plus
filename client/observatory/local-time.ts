export function localTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone || zone === "UTC" || zone === "Etc/UTC") return undefined;
    return zone;
  } catch {
    return undefined;
  }
}

const pad = (value: number) => String(value).padStart(2, "0");
let cached: { zone: string; formatter: Intl.DateTimeFormat } | undefined;

function localParts(date: Date, zone: string | undefined) {
  if (zone) {
    try {
      if (cached?.zone !== zone) {
        cached = { zone, formatter: new Intl.DateTimeFormat("zh-CN", {
          timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", second: "2-digit",
        }) };
      }
      const parts = Object.fromEntries(cached.formatter.formatToParts(date).map(part => [part.type, part.value]));
      if (parts.year && parts.month && parts.day && parts.hour && parts.minute && parts.second) return parts;
    } catch {}
  }
  return {
    year: String(date.getFullYear()), month: pad(date.getMonth() + 1), day: pad(date.getDate()),
    hour: pad(date.getHours()), minute: pad(date.getMinutes()), second: pad(date.getSeconds()),
  };
}

export function localTime(value: number | string | Date, mode: "stamp" | "detail" | "clock" | "date" | "day" = "stamp", zone = localTimeZone()): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const p = localParts(date, zone);
  const day = `${p.month}/${p.day}`;
  if (mode === "date") return `${p.year}/${day}`;
  if (mode === "day") return day;
  const clock = `${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
  if (mode === "clock") return clock;
  return `${day} ${clock}${mode === "detail" ? ":" + p.second : ""}`;
}

export function addDays(day: string, offset: number): string {
  const date = new Date(`${day}T12:00:00`);
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
