import React from 'react';
import { EmptyProgress } from '../EmptyProgress';
import { ProgressReport } from './ProgressReport';
import { LegacyProgressArchive } from '../LegacyProgressArchive';
import type { ClientProfile } from '../../types';

interface MonthlyReportViewProps {
  clients:ClientProfile[];
  client:ClientProfile;
  onSelectClientId:(id:string)=>void;
  onUpdateClient:(updated:ClientProfile)=>void;
}
export const MonthlyReportView:React.FC<MonthlyReportViewProps> = ({clients,client,onSelectClientId,onUpdateClient}) => {
  if(client.assessments?.length)return <div><ProgressReport key={client.id} clients={clients} client={client} onSelectClientId={onSelectClientId} onUpdateClient={onUpdateClient}/><LegacyProgressArchive client={client} coachOnly/></div>;
  return <div className="max-w-4xl mx-auto">
    <select value={client.id} onChange={e=>onSelectClientId(e.target.value)} aria-label="Client" className="text-base font-semibold mb-2 max-w-full">{clients.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select>
    <EmptyProgress title={`No report for ${client.name} yet`} text="Complete an assessment to create a report. A second dated assessment enables a comparison."/>
    <LegacyProgressArchive client={client} coachOnly/>
  </div>;
};
