/**
 * 今日の日付（YYYY-MM-DD）を、使っているパソコンの現地時間で返す。
 *
 * new Date().toISOString() は UTC（世界標準時）の日付になるため、
 * 日本・韓国では朝9時より前、シンガポールでは朝8時より前に開くと前日の日付になってしまう。
 */
export function todayLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
