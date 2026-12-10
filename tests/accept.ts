import assert from "node:assert/strict";
import { issue, verify } from "../src/reports/archive.js";
import { evidence } from "../src/reports/evidence.js";
import { disclose } from "../src/reports/disclosure.js";
import { compare } from "../src/reports/changes.js";
import { inspectIntake } from "../src/reports/intake.js";
import { delivery, disclose as discloseRow, fixture } from "./fixtures.js";

const work = await fixture();
try {
  const before = work.local("at-85.json");
  const after = work.local("at-100.json");
  const early = await issue({ ...work.inputs, width: 1 }, 85, before);
  const later = await issue({ ...work.inputs, width: 7 }, 100, after);
  assert.equal(early.report.screenings[0].selected, "Afternoon");
  assert.equal(later.report.screenings[0].selected, "Morning");
  assert.deepEqual(later.report.summary.counts, { allocated: 2, refused: 0, received_later: 0 });
  assert.equal((await verify(before, work.inputs)).verified, true);
  assert.equal((await verify(after, work.inputs)).verified, true);

  // Internal: original bytes and coordinates, so the desk can re-check a signature.
  const citation = await evidence(after, work.inputs.manifest, "First");
  assert.equal(citation.records.length, 2);
  assert.match(citation.records[0].text, /首映/);

  // External: the community credential quotes only the passage the holder opened, with no
  // byte coordinates, row digests or sealed note text.
  const card = (await disclose(after, "First")).credential;
  assert.equal(card.screening.room, "Gallery");
  assert.deepEqual(card.screening.grants.find(row => row.holder === "NorthStudio")?.passages, []);
  const serialised = JSON.stringify(card);
  assert.ok(!serialised.includes("第二行"));
  assert.ok(!serialised.includes("\"start\""));

  const change = await compare(before, after);
  const cancellation = await inspectIntake(after, "NorthStudio", "Withdraw");
  assert.deepEqual(change.screenings.map(row => row.change), ["slot", "outcome"]);
  assert.equal(cancellation.filings[0].prior?.delivery, "Notice");

  // Opened material flows into the public card, and a replacement of the original still trips
  // the internal check while the card itself remains the issued one.
  const open = await fixture({ bytes: Buffer.concat([work.bytes,
    delivery("NorthStudio", "OpenFirst", 95, [discloseRow("OpenFirst", 1,
      { material: "RiverOne", targetVersion: 1, passage: "首映, \"合作\"" })])]) });
  try {
    const target = open.local("opened.json");
    await issue(open.inputs, 100, target);
    const opened = await disclose(target, "First");
    assert.deepEqual(opened.credential.screening.grants.find(row => row.reference.endsWith("RiverOne"))?.passages,
      ["首映, \"合作\""]);
    const again = await disclose(target, "First");
    assert.deepEqual(again.credential, opened.credential);
  } finally {
    await open.close();
  }

  console.log(JSON.stringify({
    festival: early.report.festival,
    firstIssue: { cutoff: 85, selection: early.report.screenings[0].selected },
    secondIssue: { cutoff: 100, selection: later.report.screenings[0].selected },
    verified: true,
    differences: change.screenings.map(row => row.change),
    citations: citation.records.length,
    publicBaseline: { room: card.screening.room, begin: card.screening.begin, end: card.screening.end },
  }));
} finally {
  await work.close();
}
