import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { validateAssistantImage, visionChallenge } from "./assistant-image.ts";
import { modelMessages } from "./assistant-model.ts";
import { extensionEligible, extensionEnd } from "../../../packages/contracts/src/copilot.ts";

describe("Copilot image messages", () => {
  it.each(["jpeg", "png", "webp"] as const)("preserves %s bytes and rejects misleading headers", async format => {
    const img = await sharp({ create: { width: 24, height: 30, channels: 3, background: "red" } }).toFormat(format).toBuffer();
    const image = "data:image/" + format + ";base64," + img.toString("base64");
    await validateAssistantImage(image);
    expect(modelMessages([{ role: "user", content: "截图", image }])).toEqual([{ role: "user", content: [
      { type: "text", text: "截图" }, { type: "image_url", image_url: { url: image } }
    ] }]);
    await expect(validateAssistantImage(image.replace(format, format === "jpeg" ? "webp" : "jpeg"))).rejects.toThrow();
    await expect(validateAssistantImage(image.slice(0, 55))).rejects.toThrow();
  });
  it("checks pixels and refuses remote resources and invalid payloads", async () => {
    const png = await sharp({ create: { width: 5001, height: 5000, channels: 3, background: "red" } }).png().toBuffer();
    for (const url of ["https://example.org/image.png", "data:image/png;base64,YQ==", "data:image/png;base64," + png.toString("base64")])
      await expect(validateAssistantImage(url)).rejects.toThrow();
    const { image, answer } = await visionChallenge();
    await validateAssistantImage(image);
    expect(answer.match(/red|green|blue|yellow/g)?.sort()).toEqual(["blue", "green", "red", "yellow"]);
  });
});

describe("single-order extension eligibility", () => {
  const plan = { propertyId: "p", orderId: "o", unitId: "u", revisionId: "r", room: "301", from: "2028-02-28", to: "2028-03-01", reason: "" };
  const view = {
    accessLevel: "WRITE", allowedActions: [{ code: "EXTEND_STAY", enabled: true }],
    order: { property_id: "p", id: "o", current_revision_id: "r", status: "CHECKED_IN", stay_type: "TRANSIENT",
      booking_channel_code: "WECOM", member_id: null, member_contract_id: null },
    effectiveArrangement: { businessDate: "2028-02-27", arrivalDate: "2028-02-26", departureDate: plan.from },
    currentSegment: { inventoryUnitId: "u" },
    pricingRevisions: [{ id: "r", pricing_basis: "POLICY", difference_from_policy_minor: 0 }]
  };
  it("uses the existing departure across leap day, rejecting conflicting dates and shortening", () => {
    expect(extensionEnd(plan.from, 2)).toBe(plan.to);
    expect(extensionEnd(plan.from, 2, "2028-03-02")).toBeUndefined();
    expect(extensionEligible(view, plan)).toBe(true);
    for (const to of ["2028-02-27", "2028-02-28", "2028-02-30", "2029-03-06"])
      expect(extensionEligible(view, { ...plan, to })).toBe(false);
  });
  it("cannot use the shared adjustment button to bypass disabled extension, changed order or special prices", () => {
    for (const patch of [
      { accessLevel: "READ" }, { allowedActions: [{ code: "SHORTEN_STAY", enabled: true }] },
      { currentSegment: { inventoryUnitId: "another" } },
      { effectiveArrangement: { ...view.effectiveArrangement, businessDate: "2028-02-29" } },
      { pricingRevisions: [{ id: "r", pricing_basis: "MANUAL_ADJUSTMENT", difference_from_policy_minor: -100 }] }
    ]) expect(extensionEligible({ ...view, ...patch }, plan)).toBe(false);
    for (const patch of [{ id: "other" }, { property_id: "other" }, { status: "RESERVED" }, { current_revision_id: "new" },
      { stay_type: "FREE" }, { member_id: "member" }, { booking_channel_code: "CTRIP" }])
      expect(extensionEligible({ ...view, order: { ...view.order, ...patch } }, plan)).toBe(false);
  });
});
