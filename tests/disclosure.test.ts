import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { readChunks } from "../src/exchange/delivery.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { replay } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { issue, readSeal } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { disclose } from "../src/reports/disclosure.js";
import { inspectIntake } from "../src/reports/intake.js";
import { delivery, disclose as discloseRow, fixture, grant, initial, city, policy, request } from "./fixtures.js";

const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][], partner = "NorthStudio") =>
  delivery(partner, id, received, rows);

test("a disclosure opens only its exact version and exact passage, and never retroactively", () => {
  const original = north("Original", 40, [grant("RiverOne", 1, { note: "首映, \"合作\"\n第二行" })]);
  const opened = north("OpenOne", 50, [discloseRow("OpenOne", 1,
    { material: "RiverOne", targetVersion: 1, passage: "首映, \"合作\"" })]);
  const revised = north("Revise", 60, [grant("RiverOne", 2, { end: 210, note: "首映, \"合作\"\n第三行" })]);
  const files = [source("Intake", original, opened, revised)];

  const first = replay(catalogue, files, 55);
  assert.deepEqual(first.decisions.map(row => row.outcome), ["applied", "applied"]);
  assert.deepEqual(first.disclosures.map(row => row.passage), ["首映, \"合作\""]);

  // Version 2 has different bytes for the same opening; the version-1 permission does not carry over.
  const later = replay(catalogue, files, 60);
  assert.equal(later.grants[0].version, 2);
  assert.deepEqual(later.disclosures.map(row => row.targetVersion), [1]);
});

test("a disclosure citing the wrong version or a passage absent from the note is refused", () => {
  const original = north("Original", 40, [grant("RiverOne", 1, { note: "Community screening" })]);
  const wrong = north("Wrong", 50, [discloseRow("Wrong", 1,
    { material: "RiverOne", targetVersion: 2, passage: "Community screening" })]);
  const absent = north("Absent", 51, [discloseRow("Absent", 1,
    { material: "RiverOne", targetVersion: 1, passage: "Not in the note" })]);
  const registry = replay(catalogue, [source("Intake", original, wrong, absent)], 60);
  assert.deepEqual(registry.decisions.map(row => row.outcome), ["applied", "unmatched", "unmatched"]);
  assert.deepEqual(registry.disclosures, []);
});

test("one co-holder opening its note cannot open another holder's note", () => {
  const northGrant = north("NorthOne", 40, [grant("RiverOne", 1, { note: "North private" })]);
  const cityGrant = north("CityOne", 41, [grant("CityFull", 1, { note: "City private" })], "CityUnit");
  const intrusion = north("CityOpens", 50, [discloseRow("CityOpens", 1,
    { material: "RiverOne", targetVersion: 1, passage: "North private" })], "CityUnit");
  const registry = replay(catalogue, [source("Intake", northGrant, cityGrant, intrusion)], 60);
  assert.equal(registry.disclosures.length, 0);
  assert.equal(registry.decisions.at(-1)?.outcome, "unmatched");
});

test("a disclosed passage is cancelled separately and never widens the rest of the note", () => {
  const note = "Community screening\nInternal budget line";
  const original = north("Original", 40, [grant("RiverOne", 1, { note })]);
  const opened = north("OpenOne", 50, [discloseRow("OpenOne", 1,
    { material: "RiverOne", targetVersion: 1, passage: "Community screening" })]);
  const closed = north("CloseOne", 70, [["CANCEL", "OpenOne", "2", "disclose", "Consent withdrawn"]]);
  const files = [source("Intake", original, opened, closed)];
  const before = replay(catalogue, files, 60);
  assert.deepEqual(before.disclosures.map(row => row.passage), ["Community screening"]);
  const after = replay(catalogue, files, 70);
  assert.deepEqual(after.disclosures, []);
  assert.deepEqual(after.decisions.map(row => row.outcome), ["applied", "applied", "cancelled"]);
});

test("public credentials quote only opened passages and carry no byte coordinates or row digests", async t => {
  const bytes = Buffer.concat([
    initial, city,
    north("OpenOne", 70, [discloseRow("OpenOne", 1,
      { material: "RiverOne", targetVersion: 1, passage: "首映, \"合作\"" })]),
  ]);
  const work = await fixture({ bytes });
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const sealed = await readSeal(target);
  const answer = await disclose(target, "First");
  assert.equal(answer.verified, true);
  assert.equal(answer.credential.report, sealed.checksum);
  assert.equal(answer.credential.cutoff, 100);
  assert.equal(answer.credential.screening.outcome, "allocated");
  assert.equal(answer.credential.screening.room, "Gallery");
  const serialised = JSON.stringify(answer.credential);
  assert.ok(!serialised.includes("第二行"));
  assert.ok(!serialised.includes("\"start\""));
  assert.ok(!serialised.includes("\"sha\""));
  assert.ok(!serialised.includes("\"origin\""));
  const card = answer.credential.screening.grants.find(row => row.holder === "NorthStudio");
  assert.deepEqual(card?.passages, ["首映, \"合作\""]);
  // The co-holder never opened anything, so its grant quotes nothing.
  const cityCard = answer.credential.screening.grants.find(row => row.holder === "CityUnit");
  assert.deepEqual(cityCard?.passages, []);
});

test("a passage keeps its line breaks and quotes exactly as received", async t => {
  const bytes = Buffer.concat([
    initial, city,
    north("OpenMulti", 70, [discloseRow("OpenMulti", 1,
      { material: "RiverOne", targetVersion: 1, passage: "首映, \"合作\"\r\n第二行" })]),
  ]);
  const work = await fixture({ bytes });
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const card = (await disclose(target, "First")).credential;
  const grant = card.screening.grants.find(row => row.reference.endsWith("RiverOne"));
  assert.deepEqual(grant?.passages, ["首映, \"合作\"\r\n第二行"]);
  // JSON transport preserves the line break and quote characters verbatim.
  const round = JSON.parse(JSON.stringify(card));
  assert.equal(round.screening.grants.find((row: { reference: string }) =>
    row.reference.endsWith("RiverOne")).passages[0], "首映, \"合作\"\r\n第二行");
});

test("the external query reproduces the issued slot and rejects an edited credential", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const fresh = await disclose(target, "First");
  await work.json("credential.json", fresh.credential);
  const checked = await disclose(target, "First", work.local("credential.json"));
  assert.deepEqual(checked.credential, fresh.credential);
  const altered = structuredClone(fresh.credential);
  altered.screening.begin = (altered.screening.begin ?? 0) + 1;
  await work.json("credential.json", altered);
  await assert.rejects(disclose(target, "First", work.local("credential.json")), /differs|checksum/);
  await assert.rejects(disclose(target, "Second", work.local("credential.json")), /differs/);
});

test("internal evidence still detects a replaced original where the public card stays stable", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const card = await disclose(target, "First");
  const original = Buffer.from(work.bytes);
  // Replacing a byte changes the delivery digest and the cited row digest but not the issued card.
  original[6] = original[6] === 0x41 ? 0x42 : 0x41;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(work.local("receipts.csv"), original);
  await assert.rejects(evidence(target, work.inputs.manifest, "First"), /digest changed/);
  assert.deepEqual((await disclose(target, "First")).credential, card.credential);
});

test("two issued periods both resolve to the same performed screening when the bytes agree", async t => {
  const work = await fixture();
  t.after(work.close);
  const early = work.local("at-85.json");
  const later = work.local("at-100.json");
  await issue(work.inputs, 85, early);
  await issue(work.inputs, 100, later);
  const first = await disclose(early, "First");
  const second = await disclose(later, "First");
  assert.equal(first.credential.screening.outcome, "allocated");
  assert.equal(second.credential.screening.outcome, "allocated");
  assert.equal(first.credential.screening.request, second.credential.screening.request);
  // Each credential names a real performed slot in its own issue; the slots may differ across
  // cutoffs, but neither may name a candidate that was not chosen.
  for (const [answer, report] of [[first, early], [second, later]] as const) {
    const issued = await readSeal(report);
    const decision = issued.report.screenings.find(row => row.id === "First")!;
    const chosen = decision.attempts.find(row => row.choice === decision.selected)!;
    assert.equal(answer.credential.screening.room, chosen.room);
    assert.equal(answer.credential.screening.begin, chosen.begin);
    assert.equal(answer.credential.screening.end, chosen.end);
  }
  // Each credential binds to its own issued report.
  await work.json("first.json", first.credential);
  await assert.rejects(disclose(later, "First", work.local("first.json")), /different issued report/);
});

test("a request that was not performed has no public card to hand out", async t => {
  const work = await fixture({ book: { bookings: [], requests: [
    request("Only", { received: 120, choices: [{ id: "Late", room: "Gallery", start: 150 }] }),
  ] } });
  t.after(work.close);
  const target = work.local("issued.json");
  const report = await issue(work.inputs, 100, target);
  assert.equal(report.report.screenings[0].outcome, "received_later");
  assert.deepEqual(report.report.credentials, []);
  await assert.rejects(disclose(target, "Only"), /no performed screening/);
});

test("CLI disclose emits the public card and accepts a previously issued credential", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const printed = JSON.parse((await run(process.execPath, ["dist/src/cli.js", "disclose",
    "--report", target, "--request", "First"])).stdout);
  assert.equal(printed.verified, true);
  assert.equal(printed.credential.screening.request, "First");
  await work.json("card.json", printed.credential);
  const echoed = JSON.parse((await run(process.execPath, ["dist/src/cli.js", "disclose",
    "--report", target, "--request", "First", "--credential", work.local("card.json")])).stdout);
  assert.deepEqual(echoed.credential, printed.credential);
});

test("malformed disclosure rows are refused without affecting licence decisions", () => {
  const original = north("Original", 40, [grant("RiverOne", 1, { note: "Community screening" })]);
  const badTarget = north("BadTarget", 60, [["DISCLOSE", "BadTarget", "1", "grant", "RiverOne", "1"]]);
  const badVersion = north("BadVersion", 61, [["DISCLOSE", "BadVersion", "1", "grant", "RiverOne", "0", "Community screening"]]);
  const registry = replay(catalogue, [source("Intake", original, badTarget, badVersion)], 70);
  assert.deepEqual(registry.decisions.map(row => row.outcome), ["applied", "refused", "refused"]);
  assert.equal(registry.grants.length, 1);
  assert.deepEqual(registry.disclosures, []);
});

test("intake shows a disclosure filing alongside the material it opened", async t => {
  const bytes = Buffer.concat([initial, city,
    north("OpenOne", 70, [discloseRow("OpenOne", 1,
      { material: "RiverOne", targetVersion: 1, passage: "首映, \"合作\"" })])]);
  const work = await fixture({ bytes });
  t.after(work.close);
  const target = work.local("issued.json");
  await issue(work.inputs, 100, target);
  const intake = await inspectIntake(target, "NorthStudio", "OpenOne");
  assert.equal(intake.filings.length, 1);
  assert.equal(intake.filings[0].outcome, "applied");
  assert.equal(intake.findings[0].state, "consistent");
});
