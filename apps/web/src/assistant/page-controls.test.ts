import { describe, expect, it } from "vitest";
import { parseBatch } from "./page-controls";

const controls = [{ op: "point" }, { op: "fill" }, { op: "click" }] as const;
describe("account-scoped page instructions", () => {
  it("allows an edit followed by one transition, or a series of pointer targets", () => {
    const steps = [{ id: 1, op: "fill", value: "客人" }, { id: 2, op: "click" }];
    expect(parseBatch(JSON.stringify({ steps }), controls).steps).toEqual(steps);
    expect(parseBatch('{"steps":[{"id":0,"op":"hover"},{"id":2,"op":"point"}]}', controls).steps).toHaveLength(2);
  });
  it("accepts a reasoned pause without granting transition or paging rights", () => {
    const pause = { steps: [], pause: true, note: "同名住客，请先手选一位。" };
    expect(parseBatch(JSON.stringify(pause), controls)).toEqual(pause);
    for (const invalid of [{ note: "  " }, { note: 3 }, { pause: "true" }, { next: true },
      { steps: [{ id: 2, op: "click" }] }, { steps: [{ id: 0, op: "fill", value: "abc" }] }]) {
      expect(() => parseBatch(JSON.stringify({ ...pause, ...invalid }), controls)).toThrow();
    }
  });
  it.each([
    '[{"id":0,"op":"click"}]', '[{"id":0,"op":"fill","value":"true"}]',
    '[{"id":2,"op":"click"},{"id":1,"op":"fill","value":"a"}]',
    '[{"id":2,"op":"click"},{"id":2,"op":"click"}]', '[{"id":1,"op":"click"}]',
    '[{"op":"click","selector":"button"}]', '[{"id":-1,"op":"click"}]',
    '[{"id":3,"op":"click"}]', '[{"id":1,"op":"eval"}]', '[{"id":1,"op":"fill","value":null}]'
  ])("rejects the whole invalid batch %s", steps => {
    expect(() => parseBatch('{"steps":' + steps + '}', controls)).toThrow();
  });
});

describe("bounded calendar and screen selections", () => {
  const rows = [{ op: "range" }, ...controls] as const;
  it("only accepts one final calendar selection using two ISO dates", () => {
    const step = { id: 0, op: "range", value: "2026-12-30/2027-01-01" };
    expect(parseBatch(JSON.stringify({ steps: [step] }), rows).steps).toEqual([step]);
    for (const steps of [
      [{ ...step, id: 1 }], [{ ...step, value: "整个月" }], [{ ...step, value: "301" }],
      [step, { id: 3, op: "click" }], [{ ...step, op: "click" }]
    ]) expect(() => parseBatch(JSON.stringify({ steps }), rows)).toThrow();
  });
  it("can request more controls only without performing any action or specifying an offset", () => {
    expect(parseBatch('{"steps":[],"next":true}', rows)).toEqual({ steps: [], next: true });
    for (const raw of ['{"steps":[],"next":150}', '{"steps":[{"id":3,"op":"click"}],"next":true}',
      '{"steps":[],"next":true,"note":"已完成"}']) expect(() => parseBatch(raw, rows)).toThrow();
  });
});

it("rejects a choice outside the offered page before starting any of the edits", () => {
  const controls = [{ op: "fill", clearable: true }, { op: "fill", optionWindow: { start: 150, end: 154 } }] as const;
  const batch = (value: string) => JSON.stringify({ steps: [{ id: 0, op: "fill", value: "" }, { id: 1, op: "fill", value }] });
  expect(parseBatch(batch("153"), controls).steps).toHaveLength(2);
  for (const wrong of ["149", "154", "-1", "", "1.5e2"]) expect(() => parseBatch(batch(wrong), controls)).toThrow();
  expect(() => parseBatch(batch("150"), [{ op: "fill" }, controls[1]])).toThrow();
});
