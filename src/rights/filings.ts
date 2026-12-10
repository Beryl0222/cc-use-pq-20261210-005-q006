import type { Entry, Origin } from "../exchange/delivery.js";
import { id,integer,passage } from "./check.js";
import { interval,use,type Interval,type Use } from "./catalogue.js";

interface Revision {
  key:string;
  version:number;
  received:number;
  origin:Origin;
}

export interface Grant extends Revision,Interval {
  kind:"grant";
  film:string;
  edition:string;
  district:string;
  track:string;
  use:Use;
  seats:number;
  allowance:number;
  note:string;
}

export interface Hold extends Revision,Interval {
  kind:"hold";
  film:string;
  edition:string;
  district:string;
  use:Use;
  note:string;
}

export interface Cancel extends Revision {
  kind:"cancel";
  target:"grant"|"hold"|"disclose";
  reason:string;
}

/** A holder's statement that one exact passage of an already-filed note may be published. */
export interface Disclose extends Revision {
  kind:"disclose";
  target:"grant"|"hold";
  material:string;
  targetVersion:number;
  passage:string;
}

export type Filing=Grant|Hold|Cancel|Disclose;

export function filing(item:Entry,received:number):Filing {
  const [kind,key,version,...cells]=item.cells;
  const base={key:id(key,"filing id"),version:integer(version,"version",1,99999),origin:item.origin,received};
  if (kind==="GRANT"&&cells.length===10) {
    const [film,edition,district,track,purpose,begin,end,seats,allowance,note]=cells;
    return {...base,kind:"grant",film:id(film,"film"),edition:id(edition,"edition"),district:id(district,"district"),
      track:id(track,"track"),use:use(purpose),...interval(begin,end),seats:integer(seats,"seats",1,10000),
      allowance:integer(allowance,"allowance",1,999),note:passage(note,"note")};
  }
  if (kind==="HOLD"&&cells.length===7) {
    const [film,edition,district,purpose,begin,end,note]=cells;
    return {...base,kind:"hold",film:id(film,"film"),edition:id(edition,"edition"),district:id(district,"district"),
      use:use(purpose),...interval(begin,end),note:passage(note,"note")};
  }
  if (kind==="CANCEL"&&cells.length===2) {
    const [target,reason]=cells;
    if (target!=="grant"&&target!=="hold"&&target!=="disclose") throw new Error("unrecognized cancellation target");
    return {...base,kind:"cancel",target,reason:passage(reason,"reason")};
  }
  if (kind==="DISCLOSE"&&cells.length===4) {
    const [target,material,targetVersion,text]=cells;
    if (target!=="grant"&&target!=="hold") throw new Error("unrecognized disclosure target");
    return {...base,kind:"disclose",target,material:id(material,"filing id"),
      targetVersion:integer(targetVersion,"target version",1,99999),passage:passage(text,"passage")};
  }
  throw new Error("unrecognized filing shape");
}

export function reference(row:Filing) {
  const kind=row.kind==="cancel"?row.target:row.kind;
  return [row.origin.partner,kind,row.key].join("/");
}

export function scope(row:Grant|Hold) {
  return [row.film,row.edition,row.district,row.use].join("/");
}

/** A disclosure stays attached to the same filed material across its own revisions. */
export function disclosureScope(row:Disclose) {
  return [row.target,row.material].join("/");
}

/** The filing a disclosure opens, named exactly as the register names it. */
export function disclosureTarget(row:Disclose) {
  return [row.origin.partner,row.target,row.material].join("/");
}

export function filingScope(row:Grant|Hold|Disclose) {
  return row.kind==="disclose"?disclosureScope(row):scope(row);
}
