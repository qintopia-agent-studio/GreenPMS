// A row represents the actual dates mounted by the inventory grid. The planner
// supplies dates only. The grid owns the selection and its existing eligibility checks.
type SelectDates = (first: HTMLElement, last: HTMLElement) => void;
const rows = new WeakMap<HTMLElement, SelectDates>();

export function registerCalendarRow(row: HTMLElement | null, select: SelectDates) {
  if (row) rows.set(row, select);
}

export function calendarCells(row: HTMLElement) {
  return [...row.querySelectorAll<HTMLElement>(':scope > [data-room-status-cell="true"]')];
}

export function calendarRange(row: HTMLElement, value: string) {
  const [arrival = "", departure = ""] = value.split("/");
  const start = Date.parse(arrival), end = Date.parse(departure);
  const cells = calendarCells(row);
  const selection = cells.filter(el => {
    const date = el.dataset.serviceDate;
    return date && date >= arrival && date < departure;
  });
  const first = selection[0], last = selection.at(-1);
  const unit = row.closest<HTMLElement>("[data-room-status-row]")?.dataset.roomStatusRow;
  const dateAt = (i: number) => new Date(start + i * 86400000).toISOString().slice(0, 10);
  if (!unit || !first || !last || !rows.has(row) || (end - start) / 86400000 !== selection.length
    || dateAt(0) !== arrival || dateAt(selection.length) !== departure
    || selection.some((el, i) => el.dataset.unitId !== unit || el.dataset.serviceDate !== dateAt(i))) {
    throw new Error("日期不完整或已超出当前房态日历，请先切换日期范围。");
  }
  const labels = selection.map(el => el.getAttribute("aria-label"));
  return {
    first, last,
    select() {
      const select = rows.get(row);
      if (!select || !selection.every((el, i) => el.parentElement === row && el.isConnected
        && el.dataset.serviceDate === dateAt(i) && el.getAttribute("aria-label") === labels[i] && el.dataset.unitId === unit)) {
        throw new Error("选中的房态已有变化，请重新核对。");
      }
      select(first, last);
    }
  };
}
