import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { entityIdSchema, explorerLink } from "@aetherx/protocol/dashboard";

/** Same-origin deep link. Authentication remains required after opening it. */
export function taskLink(jobId: string): string {
  entityIdSchema.parse(jobId);
  return `#task=${encodeURIComponent(jobId)}`;
}
export function taskFromHash(hash: string): string {
  try {
    if (!hash.startsWith("#task=")) return "";
    return entityIdSchema.parse(decodeURIComponent(hash.slice(6)));
  } catch { return ""; }
}
/** QR generation is local. No third-party image service sees the signature. */
export async function transactionQr(signature: string): Promise<string> {
  return QRCode.toDataURL(explorerLink(signature), { errorCorrectionLevel: "M", margin: 4, width: 240 });
}
export function TransactionLink({ signature, label }: { signature: string; label: string }) {
  const [image, setImage] = useState("");
  useEffect(() => {
    let active = true;
    setImage("");
    void transactionQr(signature).then((value) => { if (active) setImage(value); }).catch(() => {});
    return () => { active = false; };
  }, [signature]);
  const url = explorerLink(signature);
  return <div className="transaction-link">
    <a href={url} target="_blank" rel="noopener noreferrer">{label}</a>
    <details><summary>Signature and QR code</summary>
      <p className="mono">{signature}</p>
      {image ? <a href={url} target="_blank" rel="noopener noreferrer">
        <img src={image} width="240" height="240" alt={`${label} QR code`} />
      </a> : <p>Use the Explorer link if the QR code is unavailable.</p>}
    </details>
  </div>;
}
