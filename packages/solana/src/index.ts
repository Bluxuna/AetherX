/**
 * Solana settlement building blocks. Implemented: network/account checks
 * (S3-02) and narrow transfer construction and inspection (S3-04). Signing,
 * persistence, broadcasting, and reconciliation (S3-03, S3-05–S3-08) and
 * receipt verification (S3-09) do not exist yet.
 */
export * from "./constants.js";
export * from "./network.js";
export * from "./transfer.js";

/** No signing or broadcasting exists yet. */
export const settlementEnabled = false;
