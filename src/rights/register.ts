import type { Delivery, Origin, Source } from "../exchange/delivery.js";
import { distinct,order } from "./check.js";
import { findEdition,type Policy } from "./catalogue.js";
import { disclosureTarget,filing,filingScope,reference,type Disclose,type Filing,type Grant,type Hold } from "./filings.js";

interface Reported {
  file:string; partner:string|null; delivery:string|null; received:number|null;
  start:number;end:number;sha:string;
  status:"received"|"repeat"|"competing"|"unclosed"|"unknown_partner";
  faults:Delivery["faults"];
}

function receive(policy:Policy,files:Source[],cutoff:number) {
  distinct(files.map(row=>row.label),"source label");
  const known=new Set(policy.partners);
  const all:Reported[]=[];
  const grouped=new Map<string,{note:Reported;delivery:Delivery}[]>();
  const sorted=files.slice().sort((a,b)=>order(a.label,b.label));
  for (const file of sorted) for (const delivery of file.deliveries) {
    const h=delivery.header;
    if (h&&h.received>cutoff) continue;
    const note:Reported={file:file.label,partner:h?.partner??null,delivery:h?.id??null,received:h?.received??null,
      start:delivery.start,end:delivery.end,sha:delivery.sha,status:"unclosed",faults:delivery.faults};
    all.push(note);
    if (!h||!delivery.valid) continue;
    if (!known.has(h.partner)) {
      note.status="unknown_partner";
      continue;
    }
    const key=h.partner+"/"+h.id;
    const found=grouped.get(key)??[];
    found.push({note,delivery});
    grouped.set(key,found);
  }
  const valid:Delivery[]=[];
  for (const next of grouped.values()) {
    if (next.some(row=>row.delivery.sha!==next[0].delivery.sha)) {
      for (const row of next) row.note.status="competing";
      continue;
    }
    const [first,...rest]=next;
    first.note.status="received";
    valid.push(first.delivery);
    for (const row of rest) row.note.status="repeat";
  }
  return {all,valid,loose:sorted.flatMap(row=>row.faults.length?[{file:row.label,faults:row.faults}]:[])};
}

export interface Disposition {
  ref:string|null;
  received:number;
  origin:Origin;
  prior?:Origin;
  outcome:string;
  detail?:string;
}

function qualified(policy:Policy,deliveries:Delivery[]) {
  const decisions:Disposition[]=[];
  const rows:Filing[]=[];
  const areas=new Set(policy.rooms.map(room=>room.district));
  for (const delivery of deliveries) for (const row of delivery.entries) {
    const minute=delivery.header!.received;
    let value:Filing|null=null;
    try {
      value=filing(row,minute);
      if (value.kind==="grant"||value.kind==="hold") {
        const material=findEdition(policy,value.film,value.edition);
        if (!material || !material.film.holders.includes(value.origin.partner)) {
          throw new Error("partner cannot file for this edition");
        }
        if (!areas.has(value.district)) throw new Error("district is unregistered");
        if (value.kind==="grant"&&!material.edition.tracks.includes(value.track)) throw new Error("edition has no such track");
      }
      rows.push(value);
    } catch(e) {
      if (!(e instanceof Error)) throw e;
      decisions.push({ref:value?reference(value):null,received:minute,origin:row.origin,outcome:"refused",detail:e.message});
    }
  }
  // Within one receipt minute, ordinary filings settle before the disclosures that cite them,
  // and a cancellation of a disclosure settles after the disclosure it targets.
  const rank = (row: Filing) => row.kind === "disclose" ? 2 :
    row.kind === "cancel" ? (row.target === "disclose" ? 3 : 1) : 0;
  rows.sort((a,b)=>a.received-b.received||rank(a)-rank(b)||
    a.version-b.version||order(reference(a),reference(b))||
    order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  return {rows,decisions};
}

interface Position {
  last:Filing;
  live:Grant|Hold|Disclose|null;
  originalScope:string;
}

function attempt(row:Filing) {
  return [reference(row),row.received,row.version].join("/");
}

function contests(entries:Filing[]) {
  const result=new Map<string,Set<string>>();
  for (const row of entries) {
    const key=attempt(row);
    const values=result.get(key)??new Set<string>();
    values.add(row.origin.sha);
    result.set(key,values);
  }
  return result;
}

/**
 * A disclosure opens only the exact version and the exact passage already on file. Because it is
 * filed under its own holder's namespace, one holder's permission never reaches a co-holder's note.
 */
function disclosureFits(row:Disclose,state:Map<string,Position>) {
  const target=state.get(disclosureTarget(row))?.live;
  if (!target||target.kind==="disclose"||target.version!==row.targetVersion) return false;
  return target.note.includes(row.passage);
}

export interface LiveDisclosure {
  reference:string;
  holder:string;
  target:"grant"|"hold";
  material:string;
  targetVersion:number;
  passage:string;
  received:number;
  origin:Origin;
}

export function replay(policy:Policy,files:Source[],cutoff:number) {
  const received=receive(policy,files,cutoff);
  const {rows,decisions}=qualified(policy,received.valid);
  const races=contests(rows);
  const state=new Map<string,Position>();
  for (const row of rows) {
    const ref=reference(row);
    const before=state.get(ref);
    const detail={ref,received:row.received,origin:row.origin,...(before?{prior:before.last.origin}:{})};
    let outcome:string;
    let detailText:string|undefined;
    if (races.get(attempt(row))!.size>1) outcome="conflict";
    else if (before && row.version<=before.last.version) {
      outcome=row.version===before.last.version&&row.origin.sha===before.last.origin.sha?"duplicate":"stale";
    } else if (row.version!==(before?.last.version??0)+1) outcome="gap";
    else if (row.kind==="cancel") {
      if (!before?.live) outcome="missing_target";
      else {
        outcome="cancelled";
        state.set(ref,{last:row,live:null,originalScope:before.originalScope});
      }
    } else if (before && before.originalScope!==filingScope(row)) outcome="changed_scope";
    else if (row.kind==="disclose" && !disclosureFits(row,state)) {
      outcome="unmatched";
      detailText="passage does not match the named filed version";
    }
    else {
      outcome=before?"revised":"applied";
      state.set(ref,{last:row,live:row,originalScope:before?.originalScope??filingScope(row)});
    }
    decisions.push({...detail,...(detailText?{detail:detailText}:{}),outcome});
  }
  decisions.sort((a,b)=>a.received-b.received||order(a.origin.file,b.origin.file)||a.origin.start-b.origin.start);
  const current=[...state.values()].flatMap(row=>row.live?[row.live]:[]);
  const disclosures:LiveDisclosure[]=[...state.values()].flatMap(({live})=>live&&live.kind==="disclose"?[{
    reference:reference(live),holder:live.origin.partner,target:live.target,material:live.material,
    targetVersion:live.targetVersion,passage:live.passage,received:live.received,origin:live.origin,
  }]:[]).sort((a,b)=>order(a.reference,b.reference));
  return {sources:received.all,loose:received.loose,decisions,
    grants:current.filter((row):row is Grant=>row.kind==="grant"),
    holds:current.filter((row):row is Hold=>row.kind==="hold"),
    disclosures};
}

export type Registry=ReturnType<typeof replay>;
