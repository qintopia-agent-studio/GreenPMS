import { useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { CommunityRecord, DashboardResponse } from "@qintopia/contracts";
import { DashboardHint } from "./DashboardHint";
import { ResidenceDuration } from "./ResidenceDuration";

const categories = [
  { key: "NEW", name: "新入住", note: "首次可核实的居住" },
  { key: "RENEWAL", name: "连续续住", note: "原单延长 / 无空夜接单" },
  { key: "RETURN", name: "回访复购", note: "再次入住记录 · 按条计" },
  { key: "DUE", name: "即将到期", note: "从今天起7天 · 未确认接续" },
  { key: "EARLY", name: "提前离店", note: "有效提前退房 · 回访线索" }
] as const;
export function ResidenceChanges({ data }: { data: DashboardResponse }) {
  const [kind, setKind] = useState<CommunityRecord["kind"] | "DURATION" | null>(null);
  const [page, setPage] = useState(0);
  const [durationType, setDurationType] = useState<"current" | "all">("current");
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const c = data.community;
  const rows = c.records.filter(row => row.kind === kind);
  function open(next: NonNullable<typeof kind>) {
    trigger.current = document.activeElement as HTMLElement;
    setKind(next); setPage(0);
    requestAnimationFrame(() => panel.current?.focus());
  }
  function close() { setKind(null); requestAnimationFrame(() => trigger.current?.focus()); }
  return <section className="dashboard-panel residence-panel" aria-labelledby="residence-title">
    <div className="dashboard-section-heading"><div><p className="section-kicker">02 / 居住变化</p><h2 id="residence-title">来过，留下，再回来</h2></div><DashboardHint label="居住变化统计说明" text="数量为可追溯的订单/日期记录，展开后分别显示可确认的住客人数。不是独立人数之和。无空夜换房接单算连续续住，有空夜才算复购。提前离店不推断满意度，少住晚数不是收入损失。" /></div>
    {c.identityApproximate ? <p className="dashboard-muted">按昵称优先、姓名辅助自动识别，续住与回访为近似统计。</p> : null}
    {kind === null ? <><div className="residence-list">{categories.map(item => <button data-copilot="open" type="button" key={item.key} onClick={() => open(item.key)}><div><strong>{item.name}</strong><span>{item.note}</span></div><b>{c.counts[item.key]}<small>条</small></b><ArrowRight size={15} aria-hidden="true" /></button>)}</div><button data-copilot="open" type="button" className="residence-duration-link" onClick={() => open("DURATION")}><span>实际住宿天数分布<small>只看已住的夜，不把未来算进来</small></span><ArrowUpRight size={17} aria-hidden="true" /></button><p className="dashboard-muted residence-note">{c.reasons.length ? "仅含可核对记录，缺项不代表没有发生。" : "点击查看记录、实际时长与原始原因。"}</p></> : <div className="residence-drilldown" ref={panel} tabIndex={-1}>
      <div className="residence-drilldown-heading"><strong>{kind === "DURATION" ? "实际住宿天数分布" : categories.find(item => item.key === kind)?.name}</strong><button data-copilot="open" type="button" className="residence-back-button" onClick={close}><ArrowLeft size={18} aria-hidden="true" />返回居住概览</button></div>
      {kind === "DURATION" ? <ResidenceDuration data={data} perspective={durationType} onPerspectiveChange={value => { setDurationType(value); setPage(0); }} /> : <>{kind === "RETURN" ? <p className="dashboard-muted">这里统计再次入住记录的条数，不是去重后的回头客人数。同一人回来两次计两条；同单同日且住宿时长相同的多人可合为一条，人数见每条详情。</p> : null}<p className="dashboard-muted">{kind === "DUE" ? "当前在住，未来7天到期；已确认无空夜接续不列入。" : `${data.range.from} 至 ${data.range.to} · ${rows.length} 条可核对记录`}</p><div className="residence-records">{rows.slice(page * 3, page * 3 + 3).map((row, i) => <article key={`${row.orderId}:${row.date}:${i}`} data-copilot-group={`${row.date} · 本页第 ${i + 1} 条`}><div><time>{row.date}</time><span>{kind === "EARLY" ? `提前 ${row.nights} 晚` : kind === "RENEWAL" ? "已确认接续" : `实际已住 ${row.nights} 晚`}</span></div><p>{row.reason}</p><footer><span>{row.people == null ? "人数待核对" : `${row.people} 人`}</span><Link to={`/orders/${encodeURIComponent(row.orderId)}`}>查看订单 <ArrowUpRight size={12} aria-hidden="true" /></Link></footer></article>)}{!rows.length ? <p className="dashboard-empty">{c.reasons.length ? "可核对资料中暂无此类记录；仍有资料待补充。" : "这个范围没有此类记录。"}</p> : null}</div><Pagination page={page} total={rows.length} size={3} onPage={setPage} /></>}
    </div>}
  </section>;
}
function Pagination({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (page: number) => void }) {
  if (total <= size) return null;
  return <div className="dashboard-pagination"><button data-copilot="open" className="dashboard-text-button" disabled={!page} onClick={() => onPage(page - 1)}>上一页</button><span>{page + 1} / {Math.ceil(total / size)}</span><button data-copilot="open" className="dashboard-text-button" disabled={(page + 1) * size >= total} onClick={() => onPage(page + 1)}>下一页</button></div>;
}
