import React from 'react';
import type { ClientProfile } from '../types';
import { weeklyProgress } from '../lib/progressIntegrity';
import { formatDate } from '../lib/workouts';

export function WeeklyProgress({client}:{client:ClientProfile}) {
  const weeks=weeklyProgress(client);
  const completed=weeks.reduce((sum,w)=>sum+w.completed,0);
  const scheduled=weeks.reduce((sum,w)=>sum+w.scheduled,0);
  return <section className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-5 min-w-0" aria-label="Weekly adherence">
    <div className="flex items-center justify-between gap-2 mb-3">
      <h2 className="font-bold text-sm">Weekly adherence</h2>
      <span className="font-semibold text-sm tabular-nums">{scheduled?Math.round(completed/scheduled*100)+'%':'—'}</span>
    </div>
    {scheduled===0?<p className="text-sm text-gray-500">No workouts due in the last six weeks.</p>:<><p className="text-xs text-gray-500 mb-3">{completed} of {scheduled} due workouts completed</p><div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
      {weeks.map(w=><div key={w.from} className="text-center min-w-0"><span className="text-xs tabular-nums">{w.scheduled?w.completed+'/'+w.scheduled:'—'}</span><div className="mt-1 h-16 bg-gray-100 rounded-lg flex items-end overflow-hidden">{w.percent!==null&&<div className="w-full bg-[#FFC809]" style={{height:w.percent+'%'}}/>}</div><span className="text-[10px] text-gray-500">{formatDate(w.from)}</span></div>)}
    </div></>}
  </section>;
}
