import {
  canonicalBytes, createAgreementNonce, hashAgreement, offerSchema, PROTOCOL_VERSION
} from "@aetherx/protocol";
import type { Agreement } from "@aetherx/protocol";
import { selectOffer } from "./offer-selection.js";
import type { SelectionInput } from "./offer-selection.js";

export interface ImmutableAcceptance {
  readonly agreement: Readonly<Omit<Agreement, "payment">> & {
    readonly payment: Readonly<Agreement["payment"]>;
  };
  readonly canonicalJson: string;
  readonly agreementHash: string;
  assertOfferMatches(candidate: unknown): void;
}

/**
 * Revalidates selection and freezes the exact accepted terms. This fixture
 * snapshot is not immutable database storage or permission to dispatch/sign/pay.
 */
export function acceptSelectedOffer(
  input: SelectionInput,
  agreementNonce: string = createAgreementNonce()
): ImmutableAcceptance {
  const { selected } = selectOffer(input);
  if (!selected) throw new Error("No eligible offer; acceptance stopped");
  const snapshot = hashAgreement({
    ...selected,
    protocolVersion: PROTOCOL_VERSION,
    agreementNonce
  });
  const acceptedOfferBytes = canonicalBytes(selected).toString("utf8");
  const agreement = Object.freeze({
    ...snapshot.agreement,
    payment: Object.freeze({ ...snapshot.agreement.payment })
  });
  return Object.freeze({
    agreement,
    canonicalJson: snapshot.bytes.toString("utf8"),
    agreementHash: snapshot.hash,
    assertOfferMatches(candidate: unknown): void {
      const offer = offerSchema.parse(candidate);
      if (canonicalBytes(offer).toString("utf8") !== acceptedOfferBytes) {
        throw new Error("Changed agreement terms require a new offer, acceptance, and authorization");
      }
    }
  });
}
