import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { issue, readSeal, compute } from "../src/reports/archive.js";
import { replay } from "../src/rights/register.js";
import { readPolicy } from "../src/rights/catalogue.js";
import { readChunks } from "../src/exchange/delivery.js";
import { buildCredential, checkCredential, issueCredential, readCredentialEnvelope } from "../src/reports/public.js";
import { evidence } from "../src/reports/evidence.js";
import { inspectIntake } from "../src/reports/intake.js";
import {
  choice, city, delivery, fixture, grant, initial, pause, policy, request, withdrawal,
} from "./fixtures.js";

const run = promisify(execFile);
const cli = (args: string[]) => run(process.execPath, ["dist/src/cli.js", ...args]);
const catalogue = readPolicy(policy);
const source = (name: string, ...bytes: Buffer[]) => readChunks(name, bytes);

const disclose = (key: string, version: number, targetKey: string, targetVersion: number,
  target = "grant", text = '可公开说明：跨"行"内容\r\n第二段') =>
  ["DISCLOSE", key, String(version), target, targetKey, String(targetVersion), text];

test("disclosure rows register only against the live, exactly matching revision", () => {
  const open = delivery("NorthStudio", "Open", 50, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const good = replay(catalogue, [source("Intake", initial, open)], 100);
  assert.equal(good.disclosures.length, 1);
  assert.equal(good.disclosures[0].text, '可公开说明：跨"行"内容\r\n第二段');
  assert.equal(good.decisions.find(row => row.ref === "NorthStudio/grant/OpenOne")?.outcome, "disclosed");

  const wrongVersion = delivery("NorthStudio", "OpenBad", 51, [disclose("OpenTwo", 1, "RiverOne", 9)]);
  const mismatch = replay(catalogue, [source("Intake", initial, wrongVersion)], 100);
  assert.equal(mismatch.disclosures.length, 0);
  assert.equal(mismatch.decisions.at(-1)?.outcome, "target_revision");

  const missing = replay(catalogue, [source("Intake", open)], 100);
  assert.equal(missing.disclosures.length, 0);
  assert.equal(missing.decisions.at(-1)?.outcome, "missing_target");

  const north = (id: string, received: number, rows: string[][]) => delivery("NorthStudio", id, received, rows);
  const revised = Buffer.concat([
    north("Original", 40, [grant("One", 1)]),
    north("Amend", 52, [grant("One", 2, { end: 195 })]),
    north("LateOpen", 55, [disclose("OpenLate", 1, "One", 1)]),
  ]);
  const late = replay(catalogue, [source("Intake", revised)], 100);
  assert.equal(late.disclosures.length, 0);
  assert.equal(late.decisions.at(-1)?.outcome, "target_revision");

  const revisedOpen = Buffer.concat([
    revised,
    north("OpenNew", 56, [disclose("OpenNew", 1, "One", 2)]),
  ]);
  const accepted = replay(catalogue, [source("Intake", revisedOpen)], 100);
  assert.equal(accepted.disclosures.length, 1);
  assert.equal(accepted.disclosures[0].targetVersion, 2);
});

test("a disclosure cannot attach to another holder's filing", () => {
  const cityOpen = delivery("CityUnit", "CityOpen", 50, [disclose("Piggyback", 1, "RiverOne", 1)]);
  const result = replay(catalogue, [source("Intake", initial, city, cityOpen)], 100);
  assert.equal(result.disclosures.length, 0);
  assert.equal(result.decisions.at(-1)?.outcome, "missing_target");
  const ownOpen = delivery("CityUnit", "OwnOpen", 51, [disclose("Own", 1, "CityFull", 1)]);
  const accepted = replay(catalogue, [source("Intake", initial, city, ownOpen)], 100);
  assert.equal(accepted.disclosures.length, 1);
  assert.equal(accepted.disclosures[0].origin.partner, "CityUnit");
});

test("a later disclosure never retroactively opens an earlier issued report", async t => {
  const work = await fixture({ bytes: Buffer.concat([initial, city]) });
  t.after(work.close);
  const early = await issue(work.inputs, 75, work.local("early.json"));
  assert.deepEqual(early.report.disclosures, []);

  const openNorth = delivery("NorthStudio", "Open", 80, [disclose("OpenOne", 1, "RiverOne", 1)]);
  await writeFile(work.local("receipts.csv"), Buffer.concat([initial, city, openNorth]));
  const later = await issue(work.inputs, 100, work.local("later.json"));
  assert.equal(later.report.disclosures.length, 1);

  const earlySeal = await readSeal(work.local("early.json"));
  assert.deepEqual(earlySeal.report.disclosures, []);
  const earlyCredential = buildCredential(earlySeal.report, earlySeal.checksum, "First");
  assert.ok(earlyCredential.holders.every(row => row.passage === null));
  const laterCredential = buildCredential(later.report, later.checksum, "First");
  assert.equal(laterCredential.holders.find(row => row.holder === "NorthStudio")?.passage,
    '可公开说明：跨"行"内容\r\n第二段');
  assert.equal(laterCredential.holders.find(row => row.holder === "CityUnit")?.passage, null);
});

test("one co-holder opening a passage does not open the other co-holder's material", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const work = await fixture({ bytes: Buffer.concat([initial, city, openNorth]) });
  t.after(work.close);
  const sealed = await issue(work.inputs, 100, work.local("issued.json"));
  const credential = buildCredential(sealed.report, sealed.checksum, "First");
  const byHolder = Object.fromEntries(credential.holders.map(row => [row.holder, row]));
  assert.ok(byHolder.NorthStudio.passage?.includes("可公开说明"));
  assert.equal(byHolder.CityUnit.passage, null);
  assert.deepEqual(Object.keys(byHolder).sort(), ["CityUnit", "NorthStudio"]);
});

test("public credentials contain no raw bytes, offsets, internal notes or citations", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [
    disclose("OpenOne", 1, "RiverOne", 1, "grant", "公开口径文本"),
  ]);
  const work = await fixture({ bytes: Buffer.concat([initial, city, openNorth]) });
  t.after(work.close);
  const sealed = await issue(work.inputs, 100, work.local("issued.json"));
  const credentialPath = work.local("credential.json");
  const envelope = await issueCredential(work.local("issued.json"), "First", credentialPath);
  const raw = JSON.parse(await readFile(credentialPath, "utf8"));
  const serialized = JSON.stringify(raw);
  for (const secret of ["origin", "start", "sha", "note", "delivery", "file", "attempts", "candidates", "faults"]) {
    assert.ok(!serialized.includes(secret), "public credential leaked " + secret);
  }
  assert.ok(!serialized.includes("Community screening"));
  assert.ok(!serialized.includes("首映"));
  const stored = await readCredentialEnvelope(credentialPath);
  assert.equal(stored.checksum, envelope.checksum);
  assert.equal(stored.credential.issued.checksum, sealed.checksum);
});

test("external check confirms the credential matches the issued screening record", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const work = await fixture({ bytes: Buffer.concat([initial, city, openNorth]) });
  t.after(work.close);
  const reportPath = work.local("issued.json");
  const sealed = await issue(work.inputs, 100, reportPath);
  const credentialPath = work.local("credential.json");
  await issueCredential(reportPath, "First", credentialPath);
  const verdict = await checkCredential(reportPath, credentialPath);
  assert.equal(verdict.verified, true);
  assert.equal(verdict.issuedChecksum, sealed.checksum);
  assert.equal(verdict.request, "First");
  assert.deepEqual(verdict.holders.map(row => row.holder).sort(), ["CityUnit", "NorthStudio"]);

  const tampered = JSON.parse(await readFile(credentialPath, "utf8"));
  tampered.credential.room = "EastHall";
  await work.json("tampered.json", tampered);
  await assert.rejects(checkCredential(reportPath, work.local("tampered.json")), /checksum disagrees/);

  const reSealed = { ...tampered, checksum: "0".repeat(64) };
  await work.json("rechecked.json", reSealed);
  await assert.rejects(checkCredential(reportPath, work.local("rechecked.json")), /checksum disagrees/);

  const other = await fixture();
  t.after(other.close);
  const otherReport = other.local("other.json");
  await issue(other.inputs, 100, otherReport);
  await assert.rejects(checkCredential(otherReport, credentialPath), /not bound/);

  await assert.rejects(issueCredential(reportPath, "Missing", work.local("x.json")), /absent/);
});

test("both public periods verify against the same actual screening result", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const bytes = Buffer.concat([initial, city, openNorth]);
  const work = await fixture({ bytes });
  t.after(work.close);
  const before = work.local("at-85.json");
  const after = work.local("at-100.json");
  await issue(work.inputs, 85, before);
  await issue(work.inputs, 100, after);
  const firstCredential = work.local("first-credential.json");
  const secondCredential = work.local("second-credential.json");
  await issueCredential(before, "First", firstCredential);
  await issueCredential(after, "First", secondCredential);
  const a = await checkCredential(before, firstCredential);
  const b = await checkCredential(after, secondCredential);
  assert.equal(a.room, b.room);
  assert.equal(a.begin, b.begin);
  assert.equal(a.end, b.end);
  assert.equal(a.issuedChecksum !== b.issuedChecksum, true);
});

test("internal evidence still cites replaced originals while the public side stays sanitized", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const work = await fixture({ bytes: Buffer.concat([initial, city, openNorth]) });
  t.after(work.close);
  const reportPath = work.local("issued.json");
  await issue(work.inputs, 100, reportPath);
  const citation = await evidence(reportPath, work.inputs.manifest, "First");
  assert.ok(citation.records.length >= 1);
  assert.ok(citation.records.some(row => row.text.includes("首映")));
  assert.ok(citation.records.every(row => typeof row.start === "number" && typeof row.end === "number"));
  const credentialPath = work.local("credential.json");
  const envelope = await issueCredential(reportPath, "First", credentialPath);
  const text = JSON.stringify(envelope);
  assert.ok(!text.includes("首映") && !text.includes("start") && !text.includes("sha"));
});

test("credential CLI issues write-once files and check returns the public verdict", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const work = await fixture({ bytes: Buffer.concat([initial, city, openNorth]) });
  t.after(work.close);
  const reportPath = work.local("issued.json");
  await issue(work.inputs, 100, reportPath);
  const credentialPath = work.local("credential.json");
  const issued = await cli(["credential", "--report", reportPath, "--request", "First", "--output", credentialPath]);
  assert.equal(JSON.parse(issued.stdout).holders, 2);
  await assert.rejects(
    cli(["credential", "--report", reportPath, "--request", "First", "--output", credentialPath]),
    /EEXIST/,
  );
  const verdict = await cli(["check", "--report", reportPath, "--credential", credentialPath]);
  assert.equal(JSON.parse(verdict.stdout).verified, true);
  await assert.rejects(cli(["check", "--report", reportPath]), /missing --credential/);
});

test("disputes and incomplete deliveries can never produce a disclosure", async t => {
  const competingOpen = delivery("NorthStudio", "NorthOriginal", 41, [
    grant("Alternate"), disclose("OpenOne", 1, "Alternate", 1),
  ]);
  const result = replay(catalogue, [
    source("First", initial),
    source("Other", competingOpen),
  ], 100);
  assert.equal(result.disclosures.length, 0);
  assert.ok(result.sources.every(row => row.status === "competing" || row.status === "repeat"));

  const malformed = Buffer.from('OPEN,1,NorthStudio,Broken,42\r\nDISCLOSE,X,1,grant,RiverOne,1,note\r\nCLOSE,1,bad\r\n');
  const broken = replay(catalogue, [source("Intake", initial, malformed)], 100);
  assert.equal(broken.disclosures.length, 0);
  assert.ok(broken.sources.some(row => row.status === "unclosed"));
});

test("future disclosures stay invisible at the historical cutoff", async t => {
  const work = await fixture();
  t.after(work.close);
  const openNorth = delivery("NorthStudio", "Open", 120, [disclose("OpenOne", 1, "RiverOne", 1)]);
  await writeFile(work.local("receipts.csv"), Buffer.concat([initial, city, openNorth]));
  const historical = await compute(work.inputs, 100);
  assert.deepEqual(historical.disclosures, []);
  const current = await compute(work.inputs, 130);
  assert.equal(current.disclosures.length, 1);
  const credential = buildCredential(current, "digest", "First");
  assert.ok(credential.holders.find(row => row.holder === "NorthStudio")?.passage);
});

test("refused screenings cannot be packaged as public credentials", async t => {
  const programme = { requests: [request("Blocked", { choices: [choice("Only", 120, "SmallHall")], seats: 40 })], bookings: [] };
  const work = await fixture({ book: programme });
  t.after(work.close);
  const sealed = await issue(work.inputs, 100, work.local("issued.json"));
  assert.equal(sealed.report.screenings[0].outcome, "refused");
  assert.throws(() => buildCredential(sealed.report, sealed.checksum, "Blocked"), /allocated/);
});

test("a disclosure can explain a live hold; after withdrawal a new disclosure finds no target", () => {
  const openHold = delivery("NorthStudio", "OpenHold", 84, [
    ["DISCLOSE", "OpenPause", "1", "hold", "Pause", "1", "停用原因的公开说明"],
  ]);
  const live = replay(catalogue, [source("Intake", initial, city, pause, openHold)], 85);
  assert.equal(live.disclosures.length, 1);
  assert.equal(live.disclosures[0].target, "hold");
  const lateOpen = delivery("NorthStudio", "LateOpen", 97, [
    ["DISCLOSE", "LatePause", "1", "hold", "Pause", "1", "撤回后才申请公开"],
  ]);
  const withdrawn = replay(catalogue, [source("Intake", initial, city, pause, withdrawal, lateOpen)], 100);
  assert.equal(withdrawn.disclosures.length, 0);
  assert.equal(withdrawn.decisions.find(row => row.ref === "NorthStudio/hold/LatePause")?.outcome, "missing_target");
});

test("disclosure filings remain visible to staff through the intake view", async t => {
  const openNorth = delivery("NorthStudio", "Open", 70, [disclose("OpenOne", 1, "RiverOne", 1)]);
  const work = await fixture({ bytes: Buffer.concat([initial, city, openNorth]) });
  t.after(work.close);
  const reportPath = work.local("issued.json");
  await issue(work.inputs, 100, reportPath);
  const intake = await inspectIntake(reportPath, "NorthStudio", "Open");
  assert.equal(intake.filings[0].outcome, "disclosed");
  assert.equal(intake.filings[0].ref, "NorthStudio/grant/OpenOne");
  assert.equal(intake.receipts[0].status, "received");
});
