import React, { useState } from 'react';
import { ArrowRight, AlertCircle, CheckCircle2, ChevronDown } from 'lucide-react';
import type { ClientProfile, ClientSection } from '../../types';
import { coachDashboard, type RosterDashboardProjection } from '../../lib/coachDashboard';
import { ClientAvatar } from '../VisualAssets';

export function CoachDashboard({clients,projections,joinedIds,cloudMode=false,onSelect,onAccess,part='metrics'}:{clients:ClientProfile[];projections?:ReadonlyMap<string, RosterDashboardProjection>;joinedIds?:Set<string>;cloudMode?:boolean;onSelect:(id:string,section:ClientSection)=>void;onAccess?:(id:string)=>void;part?:'metrics'|'attention'}) {
  const data=coachDashboard(clients,undefined,joinedIds,cloudMode,projections);
  const [showAll,setShowAll]=useState(false);
  const [expanded,setExpanded]=useState(false);
  const rows=showAll?data.attention:data.attention.slice(0,4);
  const metrics=[
    {label:'Active roster',value:String(data.activeCount),note:!data.accountStatusKnown?'Account status unavailable':data.pending?data.pending+' awaiting activation':undefined},
    {label:'Workouts this week',value:data.adherence===null?'—':data.adherence+'%',note:!data.accountStatusKnown?'Awaiting account status':data.scheduled?data.completed+'/'+data.scheduled+' due completed':'No sessions due'},
    {label:'Needs attention',value:String(data.attention.length),note:data.attention.some(a=>a.urgent)?data.attention.filter(a=>a.urgent).length+' priority':undefined},
    {label:'Assessments due',value:String(data.assessmentDue),note:'Initial or within 5 days'}
  ];
  return <div className="space-y-3 min-w-0">
    {part==='metrics'&&<section aria-label="Clients summary" className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
      {metrics.map((m,i)=><div key={m.label} className="pf-metric bg-white rounded-xl border border-gray-200/80 p-2.5 sm:p-3 min-w-0">
        <div className="text-xs font-medium text-gray-500">{m.label}</div>
        <div className={`text-xl sm:text-2xl leading-tight font-bold tabular-nums mt-1 ${i===2&&data.attention.some(a=>a.urgent)?'text-red-700':'text-[#111827]'}`}>{m.value}</div>
        {m.note&&<div className="text-[11px] text-gray-500 mt-1 break-words">{m.note}</div>}
      </div>)}
    </section>}
    {part==='attention'&&data.activeCount>0&&<section aria-label="Needs attention" className="pf-surface bg-white rounded-2xl border border-gray-200/80 px-3 py-1.5">
      <div className="flex items-center justify-between gap-2"><button type="button" aria-label="Toggle needs attention" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)} className="flex flex-1 items-center gap-2 min-h-[44px] text-left text-sm font-semibold cursor-pointer"><AlertCircle className="w-4 h-4 text-[#A16207] shrink-0"/>Needs attention <span className="rounded-full bg-[#FFF4CF] px-2 py-0.5 text-xs tabular-nums">{data.attention.length}</span><ChevronDown className={`ml-auto w-4 h-4 shrink-0 ${expanded?'rotate-180':''}`}/></button>{expanded&&data.attention.length>4&&<button type="button" onClick={()=>setShowAll(v=>!v)} aria-expanded={showAll} className="text-xs font-semibold min-h-[44px] px-2 text-[#111827] cursor-pointer">{showAll?'Show less':'View all ('+data.attention.length+')'}</button>}</div>
      {expanded&&<>{data.attention.length===0?<p className="flex items-center gap-2 text-sm text-gray-600 mt-2"><CheckCircle2 className="w-4 h-4 text-green-700 shrink-0"/>No flagged items.</p>:<div className="divide-y divide-gray-100">
        {rows.map(({client,reasons,urgent})=><div key={client.id} className="flex items-start gap-2.5 py-2 min-w-0">
          <ClientAvatar name={client.name} photoUrl={client.photoUrl} size="sm"/>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap gap-1.5 items-center"><span className="text-sm font-semibold break-words">{client.name}</span>{urgent&&<span className="flex items-center gap-1 text-[11px] font-semibold text-red-700"><AlertCircle className="w-3 h-3"/>Priority</span>}</div>
            <div className="flex flex-wrap gap-x-2 gap-y-0.5 mt-0.5">
              {reasons.map(reason=><button key={reason.code} type="button" className={`inline-flex items-center text-left gap-1 text-xs min-h-[36px] sm:min-h-[28px] break-words hover:underline cursor-pointer ${reason.severity==='urgent'?'text-red-700':'text-gray-600'}`} onClick={()=>reason.code==='access'&&onAccess?onAccess(client.id):onSelect(client.id,reason.section)} aria-label={client.name+': '+reason.label}>{reason.label}<ArrowRight className="w-3 h-3 shrink-0" aria-hidden="true"/></button>)}
            </div>
          </div>
        </div>)}
      </div>}
      <details className="border-t border-gray-100 pt-2 text-xs text-gray-500 mt-1"><summary className="cursor-pointer min-h-[32px]">How flags are calculated</summary><p className="pb-1">Based on saved workouts and assessments. Reviews are suggested every 28 days, flagged 5 days ahead. Training flags exclude accounts awaiting activation. Strength flags use the best estimated 1RM from 1–10 completed reps of the same exercise on three distinct dates within 28 days, with two consecutive declines totalling at least 10%. These are review cues, not diagnoses.</p></details></>}
    </section>}
  </div>;
}
