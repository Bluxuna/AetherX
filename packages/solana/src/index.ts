/**
 * Solana settlement building blocks: the Devnet bootstrap check (S3-01),
 * network/account checks (S3-02), narrow transfer construction and inspection
 * (S3-04), and receipt verification from the landed transaction (S3-09). Signing, persistence, broadcasting, and
 * reconciliation live in the payment worker (S3-03, S3-05–S3-08).
 */
export * from "./constants.js";
export * from "./network.js";
export * from "./transfer.js";
export * from "./receipt.js";
export * from "./bootstrap.js";
export * from "./agent-records.js";

/** This package neither signs nor broadcasts; the payment worker does. */
export const settlementEnabled = false;
