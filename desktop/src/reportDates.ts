export type ReportRange = { start: string; end: string };
export type ReportPreset =
  "recent7" | "recent30" | "month" | "previous" | "year" | "custom";

export function reportRange(preset: ReportPreset, today: string): ReportRange {
  const end = new Date(`${today}T00:00:00Z`);
  let start = new Date(end);
  if (preset === "month") start.setUTCDate(1);
  else if (preset === "previous") {
    end.setUTCDate(0);
    start = new Date(end);
    start.setUTCDate(1);
  } else if (preset === "year") start.setUTCMonth(0, 1);
  else start.setUTCDate(start.getUTCDate() - (preset === "recent7" ? 6 : 29));
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

export function reportGrain({ start, end }: ReportRange): "day" | "week" | "month" {
  const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
  return days > 90 ? "month" : days > 31 ? "week" : "day";
}

export function validReportRange({ start, end }: ReportRange, today: string) {
  return (
    !!start &&
    !!end &&
    start <= end &&
    end <= today &&
    Date.parse(end) - Date.parse(start) <= 365 * 86_400_000
  );
}
