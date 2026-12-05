/** Reads facts from persisted base64 wire bytes without trusting other columns. */
import {
  getBase64Encoder, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder
} from "@solana/kit";

function decode(wireTransaction: string) {
  return getTransactionDecoder().decode(getBase64Encoder().encode(wireTransaction));
}

/** The fee payer's signature inside the bytes. */
export function signatureOfWire(wireTransaction: string): string {
  return getSignatureFromTransaction(decode(wireTransaction));
}

/** The fee payer (first account of the compiled message). */
export function feePayerOfWire(wireTransaction: string): string {
  const payer = getCompiledTransactionMessageDecoder().decode(decode(wireTransaction).messageBytes).staticAccounts[0];
  if (payer === undefined) throw new Error("transaction has no fee payer");
  return payer;
}
