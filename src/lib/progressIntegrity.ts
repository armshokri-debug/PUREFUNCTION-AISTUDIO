import type { ClientProfile } from '../types';
import { adherence, addDays, startOfWeek, todayISO } from './workouts';

/** Calendar weeks use only persisted workouts due by the selected day. */
export function weeklyProgress(client: ClientProfile, today = todayISO(), count = 6) {
  const start = startOfWeek(today);
  return Array.from({length:count}, (_,i)=>{
    const from=addDays(start,-7*(count-1-i));
    const end=addDays(from,6);
    const to=end>today?today:end;
    const {completed,scheduled}=adherence(client,from,to,today);
    return {from,to,completed,scheduled,percent:scheduled?Math.round(completed/scheduled*100):null};
  });
}
