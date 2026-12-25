import { describe, expect, it } from "vitest";
import { parseBatch } from "./page-controls";

const controls = [{ op: "point" }, { op: "fill" }, { op: "click" }] as const;
describe("account-scoped page instructions", () => {
  it("allows an edit followed by one transition, or a series of pointer targets", () => {
    const steps = [{ id: 1, op: "fill", value: "客人" }, { id: 2, op: "click" }];
    expect(parseBatch(JSON.stringify({ steps }), controls).steps).toEqual(steps);
    expect(parseBatch('{"steps":[{"id":0,"op":"hover"},{"id":2,"op":"point"}]}', controls).steps).toHaveLength(2);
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
