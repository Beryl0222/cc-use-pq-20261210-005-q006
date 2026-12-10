import { readJSON } from "../exchange/files.js";
import { readSeal } from "./archive.js";
import { checkedCredential, credential } from "./credential.js";

/**
 * External verification. A volunteer can confirm that the slot on a credential really is the slot
 * the desk issued and read the formal licence rows behind it, without ever seeing the desk's
 * internal evidence: no byte offsets, no row digests and no note text that was not opened.
 *
 * The public answer is derived only from the issued report (whose checksum binds it to the formal
 * record). It is not an extraction of the original CSV, so nothing unlicensed can leak through.
 */

/**
 * Without a credential, produce the card the desk would hand out for this request. With one,
 * re-derive the same card from the issued report and compare, so an edited or stale credential is
 * rejected instead of being echoed back as if it were official.
 */
export async function disclose(reportPath: string, request: string, supplied?: string) {
  const sealed = await readSeal(reportPath);
  const card = supplied === undefined
    ? credential(sealed.report, request, sealed.checksum)
    : checkedCredential(sealed.report, sealed.checksum, await readJSON(supplied, 1024 * 1024));
  return { verified: true, credential: card };
}
