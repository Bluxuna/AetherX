import { describe, expect, it } from "vitest";
import { contentIntentSchema, hashContentInput } from "../src/index.js";

const input = {
  serviceId: "product-content", productId: "ceramic-mug",
  brief: "ლურჯი ჭიქა, 300 ml", outputSchemaVersion: "product-content:v1"
};

describe("content input binding", () => {
  it("hashes content fields independently of property order", () => {
    expect(hashContentInput(input)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashContentInput({
      brief: input.brief, outputSchemaVersion: input.outputSchemaVersion,
      productId: input.productId, serviceId: input.serviceId
    })).toBe(hashContentInput(input));
  });

  it("detects changed source facts or product identity", () => {
    expect(hashContentInput({ ...input, brief: "Different mug facts" })).not.toBe(hashContentInput(input));
    expect(hashContentInput({ ...input, productId: "other-product" })).not.toBe(hashContentInput(input));
  });

  it("refuses ambiguous Unicode and unsupported service versions", () => {
    expect(() => hashContentInput({ ...input, brief: "\ud800" })).toThrow();
    expect(() => hashContentInput({ ...input, outputSchemaVersion: "unknown:v9" })).toThrow();
  });

  it("does not permit model financial fields in intent output", () => {
    expect(contentIntentSchema.safeParse({
      status: "ready", serviceId: "product-content", budget: "999"
    }).success).toBe(false);
  });
});
