import React from 'react';
import type { ClientProfile } from '../types';
import { formatWeight } from '../lib/units';

/** Preserve old week-only records without treating them as verified assessments. */
export function LegacyProgressArchive({client,coachOnly=false}:{client:ClientProfile;coachOnly?:boolean}) {
  const history=[...(client.progressHistory??[])].sort((a,b)=>a.week-b.week);
  const reports=coachOnly?Object.values(client.monthlyReports??{}).filter(r=>r.coachSummary?.trim()||r.nextPhaseFocus?.length):[];
  if(!history.length&&!reports.length)return null;
  const weight=(n:number)=>Number.isFinite(n)&&n>0?formatWeight(n):'—';
  const percent=(n:number)=>Number.isFinite(n)&&n>=0&&n<=100?n+'%':'—';
  return <details className="bg-white rounded-2xl border border-gray-100 p-4 mt-4 text-sm">
    <summary className="font-semibold cursor-pointer">Archived records</summary>
    <p className="text-xs text-gray-500 mt-2">Legacy records without verified assessment dates. Not used for current progress calculations.</p>
    {history.map((p,i)=><div key={i} className="border-t border-gray-100 py-3 mt-2"><p className="font-medium">Week {p.week}</p><p>Squat {weight(p.squat1RM)} · RDL {weight(p.rdl1RM)} · Bench {weight(p.bench1RM)}</p><p>Muscle {weight(p.muscleMass)} · Fat {weight(p.fatMass)} · Body fat {percent(p.bodyFatPercent)}</p><p>Hip IR asymmetry {percent(p.hipIrAsymmetry)} · Shoulder IR {percent(p.shoulderIrAsymmetry)} · Ankle {percent(p.ankleAsymmetry)}</p></div>)}
    {reports.map(r=><div key={r.month} className="border-t border-gray-100 py-3 mt-2"><p className="font-medium">Month {r.month} · Archived coach notes</p><p className="whitespace-pre-wrap break-words">{r.coachSummary}</p>{r.nextPhaseFocus?.map((f,i)=><p key={i} className="break-words">{f}</p>)}</div>)}
  </details>;
}
