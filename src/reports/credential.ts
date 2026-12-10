import { order, checksum as checksumField, fields, id, integer, obj } from "../rights/check.js";
import type { Grant, Hold } from "../rights/filings.js";
import type { Registry } from "../rights/register.js";
import type { Decision } from "../screening/allocate.js";
import type { Request } from "../screening/requests.js";
import { fingerprint } from "./canonical.js";
import type { Report } from "./archive.js";

/**
 * What a community volunteer may see: the screening as issued, the formal licence and pause rows
 * behind it, and only the note passages each holder separately opened for that exact version.
 * Byte offsets, row digests, delivery identifiers and every unopened note stay internal.
 */

export interface PublicGrant {
  reference: string;
  holder: string;
  status: "active";
  version: number;
  film: string;
  edition: string;
  district: string;
  track: string;
  use: string;
  begin: number;
  end: number;
  seats: number;
  allowance: number;
  usesBefore: number | null;
  passages: string[];
}

export interface PublicHold {
  reference: string;
  holder: string;
  status: "active";
  version: number;
  film: string;
  edition: string;
  district: string;
  use: string;
  begin: number;
  end: number;
  passages: string[];
}

export interface PublicScreening {
  request: string;
  film: string;
  edition: string;
  track: string;
  use: string;
  seats: number;
  outcome: "allocated";
  room: string;
  begin: number | null;
  end: number | null;
  grants: PublicGrant[];
  holds: PublicHold[];
}

export interface Credential {
  schema: "screening-credential/1";
  festival: string;
  cutoff: number;
  report: string;
  screening: PublicScreening;
}

/** Only the exact passages a holder opened for the exact version that was issued. */
function openedPassages(registry: Registry, row: Grant | Hold) {
  return registry.disclosures
    .filter(item => item.holder === row.origin.partner && item.target === row.kind &&
      item.material === row.key && item.targetVersion === row.version &&
      row.note.includes(item.passage))
    .map(item => item.passage)
    .sort(order);
}

function grantView(registry: Registry, row: Grant, usesBefore: number | null): PublicGrant {
  return {
    reference: `${row.origin.partner}/grant/${row.key}`,
    holder: row.origin.partner,
    status: "active",
    version: row.version,
    film: row.film,
    edition: row.edition,
    district: row.district,
    track: row.track,
    use: row.use,
    begin: row.begin,
    end: row.end,
    seats: row.seats,
    allowance: row.allowance,
    usesBefore,
    passages: openedPassages(registry, row),
  };
}

function holdView(registry: Registry, row: Hold): PublicHold {
  return {
    reference: `${row.origin.partner}/hold/${row.key}`,
    holder: row.origin.partner,
    status: "active",
    version: row.version,
    film: row.film,
    edition: row.edition,
    district: row.district,
    use: row.use,
    begin: row.begin,
    end: row.end,
    passages: openedPassages(registry, row),
  };
}

export function publicScreening(registry: Registry, decision: Decision, request: Request): PublicScreening {
  // Only an actually performed screening gets a card. Candidates that were inspected but never
  // chosen stay out of the public view.
  if (decision.outcome !== "allocated") throw new Error("only an allocated screening gets a credential");
  const chosen = decision.attempts.find(row => row.choice === decision.selected);
  if (!chosen || chosen.end === undefined) throw new Error("allocated result is missing its interval");
  const grants = new Map(registry.grants.map(row =>
    [[row.origin.partner, row.kind, row.key].join("/"), row] as const));
  const holds = new Map(registry.holds.map(row =>
    [[row.origin.partner, row.kind, row.key].join("/"), row] as const));
  const citedGrants = new Map<string, PublicGrant>();
  const citedHolds = new Map<string, PublicHold>();
  if (chosen) {
    for (const holder of chosen.holders ?? []) {
      if (!holder.selected) continue;
      const row = grants.get(holder.selected.reference);
      if (row && !citedGrants.has(holder.selected.reference)) {
        citedGrants.set(holder.selected.reference, grantView(registry, row, holder.selected.used));
      }
    }
    for (const hold of chosen.holds ?? []) {
      const row = holds.get(hold.reference);
      if (row && !citedHolds.has(hold.reference)) citedHolds.set(hold.reference, holdView(registry, row));
    }
  }
  return {
    request: decision.id,
    film: decision.film,
    edition: decision.edition,
    track: decision.track,
    use: request.use,
    seats: request.seats,
    outcome: "allocated",
    room: chosen.room,
    begin: chosen.begin,
    end: chosen.end,
    grants: [...citedGrants.values()].sort((a, b) => order(a.reference, b.reference)),
    holds: [...citedHolds.values()].sort((a, b) => order(a.reference, b.reference)),
  };
}

export function publicScreenings(registry: Registry, decisions: readonly Decision[], requests: readonly Request[]) {
  // A community credential exists only for a screening that was actually placed. Requests that
  // were refused or not yet received have no performed result to certify.
  const byId = new Map(requests.map(request => [request.id, request]));
  return decisions.flatMap(decision => {
    if (decision.outcome !== "allocated") return [];
    const request = byId.get(decision.id);
    if (!request) throw new Error("screening has no matching request");
    return [publicScreening(registry, decision, request)];
  });
}

export function credential(report: Report, request: string, reportChecksum: string): Credential {
  const screening = report.credentials.find(row => row.request === request);
  if (!screening) {
    if (report.screenings.some(row => row.id === request)) {
      throw new Error("request has no performed screening in this issue");
    }
    throw new Error("request absent from report");
  }
  return { schema: "screening-credential/1", festival: report.festival, cutoff: report.cutoff,
    report: reportChecksum, screening };
}

/** A public check re-derives the credential from the issued report and compares, without exposing the desk's evidence. */
export function checkedCredential(report: Report, reportChecksum: string, value: unknown) {
  const input = obj(value, "credential");
  fields(input, ["schema", "festival", "cutoff", "report", "screening"], "credential");
  if (input.schema !== "screening-credential/1") throw new Error("unsupported credential schema");
  id(input.festival, "credential festival");
  integer(input.cutoff, "credential cutoff");
  checksumField(input.report, "credential source report");
  if (input.report !== reportChecksum) throw new Error("credential names a different issued report");
  if (input.festival !== report.festival || input.cutoff !== report.cutoff) {
    throw new Error("credential does not belong to this issue");
  }
  const screening = obj(input.screening, "credential screening");
  fields(screening, ["request", "film", "edition", "track", "use", "seats", "outcome", "room",
    "begin", "end", "grants", "holds"], "credential screening");
  const request = id(screening.request, "credential request");
  const expected = credential(report, request, reportChecksum);
  if (fingerprint(expected) !== fingerprint(input)) throw new Error("credential differs from the issued decision");
  // Return only the public card: the issued report, its byte coordinates and sealed notes stay at the desk.
  return expected;
}
