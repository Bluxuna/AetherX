import { describe, expect, it } from "vitest";
import { transactionQr, taskFromHash, taskLink } from "../src/TransactionLink.js";

describe("local task links and transaction QR", () => {
  it("roundtrips identifiers, including colon, without bypassing login", () => {
    expect(taskFromHash(taskLink("job:one"))).toBe("job:one");
    expect(taskFromHash("#task=../../auth/logout")).toBe("");
    expect(taskFromHash("#task=%")).toBe("");
    expect(() => taskLink("javascript:alert(1)")).toThrow();
  });
  it("generates a PNG locally for a validated Devnet signature", async () => {
    const image = await transactionQr("1".repeat(64));
    expect(image).toMatch(/^data:image\/png;base64,/);
    expect(Buffer.from(image.split(",")[1]!, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    await expect(transactionQr("https://attacker.example")).rejects.toThrow();
  });
});
