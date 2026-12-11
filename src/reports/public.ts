import { checksum, fields, id, integer, obj, order } from "../rights/check.js";
import { publish, readJSON } from "../exchange/files.js";
import { canonical, fingerprint, readSeal, type Report } from "./archive.js";

export interface PublicHolder {
  holder: string;
  licence: "granted";
  status: "covered";
  use: string;
  passage: string | null;
}

export interface PublicCredential {
  schema: "screening-credential/1";
  festival: string;
  request: string;
  film: string;
  edition: string;
  track: string;
  use: string;
  room: string;
  begin: number;
  end: number;
  holders: PublicHolder[];
  issued: { checksum: string; cutoff: number };
}

export interface PublicEnvelope {
  checksum: string;
  credential: PublicCredential;
}

type StoredDisclosure = Report["disclosures"][number];

function disclosureIndex(report: Report) {
  const index = new Map<string, StoredDisclosure>();
  for (const row of report.disclosures) {
    index.set([row.holder, row.target, row.targetKey, row.targetVersion].join("/"), row);
  }
  return index;
}

function chosenAttempt(report: Report, request: string) {
  const decision = report.screenings.find(row => row.id === request);
  if (!decision) throw new Error("request absent from report");
  if (decision.outcome !== "allocated" || !decision.selected) {
    throw new Error("credential requires an allocated screening");
  }
  const attempt = decision.attempts.find(row => row.choice === decision.selected);
  if (!attempt || attempt.end === undefined || !attempt.holders) {
    throw new Error("allocated decision is missing its selected slot");
  }
  return { decision, attempt };
}

export function buildCredential(report: Report, reportChecksum: string, request: string): PublicCredential {
  const { decision, attempt } = chosenAttempt(report, request);
  const holderResults = attempt.holders;
  if (holderResults === undefined || !holderResults.every(row => row.reason === "covered" && row.selected)) {
    throw new Error("selected slot is not fully licensed");
  }
  const end = attempt.end;
  if (end === undefined) throw new Error("allocated decision is missing its interval");
  const disclosures = disclosureIndex(report);
  const holders: PublicHolder[] = [];
  for (const result of holderResults) {
    const selected = result.selected!;
    const [, target, targetKey] = selected.reference.split("/");
    const allowed = disclosures.get(
      [selected.holder, target, targetKey, selected.version].join("/"),
    );
    holders.push({
      holder: selected.holder,
      licence: "granted",
      status: "covered",
      use: decision.use,
      passage: allowed ? allowed.text : null,
    });
  }
  holders.sort((a, b) => order(a.holder, b.holder));
  return {
    schema: "screening-credential/1",
    festival: report.festival,
    request: decision.id,
    film: decision.film,
    edition: decision.edition,
    track: decision.track,
    use: decision.use,
    room: attempt.room,
    begin: attempt.begin,
    end,
    holders,
    issued: { checksum: reportChecksum, cutoff: report.cutoff },
  };
}

export async function issueCredential(reportPath: string, request: string, output: string): Promise<PublicEnvelope> {
  const sealed = await readSeal(reportPath);
  const credential = buildCredential(sealed.report, sealed.checksum, request);
  const envelope: PublicEnvelope = { checksum: fingerprint(credential), credential };
  await publish(output, envelope);
  return envelope;
}

function readHolder(value: unknown): PublicHolder {
  const row = obj(value, "credential holder");
  fields(row, ["holder", "licence", "status", "use", "passage"], "credential holder");
  const holder = id(row.holder, "credential holder");
  if (row.licence !== "granted" || row.status !== "covered") throw new Error("credential holder is not licensed");
  const use = id(row.use, "credential use");
  if (row.passage !== null && typeof row.passage !== "string") throw new Error("credential passage has wrong shape");
  if (typeof row.passage === "string" && (!row.passage.trim() || Buffer.byteLength(row.passage) > 280)) {
    throw new Error("credential passage has wrong shape");
  }
  return { holder, licence: "granted", status: "covered", use, passage: row.passage };
}

function readCredential(value: unknown): PublicCredential {
  const row = obj(value, "public credential");
  fields(row, ["schema", "festival", "request", "film", "edition", "track", "use", "room",
    "begin", "end", "holders", "issued"], "public credential");
  if (row.schema !== "screening-credential/1") throw new Error("unsupported credential schema");
  const issued = obj(row.issued, "credential issue record");
  fields(issued, ["checksum", "cutoff"], "credential issue record");
  const begin = integer(row.begin, "credential begin", 0, 999999);
  if (!Array.isArray(row.holders) || row.holders.length < 1 || row.holders.length > 16) {
    throw new Error("credential holder count is invalid");
  }
  const holders = row.holders.map(readHolder);
  const names = holders.map(item => item.holder);
  if (new Set(names).size !== names.length) throw new Error("duplicate credential holder");
  return {
    schema: "screening-credential/1",
    festival: id(row.festival, "credential festival"),
    request: id(row.request, "credential request"),
    film: id(row.film, "credential film"),
    edition: id(row.edition, "credential edition"),
    track: id(row.track, "credential track"),
    use: id(row.use, "credential use"),
    room: id(row.room, "credential room"),
    begin,
    end: integer(row.end, "credential end", begin + 1),
    holders,
    issued: { checksum: checksum(issued.checksum, "issued report checksum"),
      cutoff: integer(issued.cutoff, "issued cutoff", 0, 1_000_000) },
  };
}

export async function readCredentialEnvelope(path: string): Promise<PublicEnvelope> {
  const input = obj(await readJSON(path, 8 * 1024 * 1024), "credential envelope");
  fields(input, ["checksum", "credential"], "credential envelope");
  const declared = checksum(input.checksum, "credential digest");
  const credential = readCredential(input.credential);
  if (declared !== fingerprint(credential)) throw new Error("credential checksum disagrees");
  return { checksum: declared, credential };
}

export async function checkCredential(reportPath: string, credentialPath: string) {
  const [sealed, envelope] = await Promise.all([readSeal(reportPath), readCredentialEnvelope(credentialPath)]);
  const { credential } = envelope;
  if (fingerprint(credential) !== envelope.checksum) throw new Error("credential checksum disagrees");
  if (credential.issued.checksum !== sealed.checksum) throw new Error("credential is not bound to this issued decision");
  const expected = buildCredential(sealed.report, sealed.checksum, credential.request);
  if (canonical(expected) !== canonical(credential)) {
    throw new Error("credential content does not match the issued decision");
  }
  return {
    verified: true,
    checksum: envelope.checksum,
    issuedChecksum: sealed.checksum,
    festival: credential.festival,
    request: credential.request,
    room: credential.room,
    begin: credential.begin,
    end: credential.end,
    holders: credential.holders.map(row => ({ holder: row.holder, passage: row.passage })),
  };
}
