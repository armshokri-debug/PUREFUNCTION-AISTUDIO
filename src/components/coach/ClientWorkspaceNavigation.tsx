import React from 'react';
import { Dumbbell, ClipboardCheck, LineChart, Target, StickyNote, Utensils, ChevronRight, type LucideIcon } from 'lucide-react';
import type { ClientSection } from '../../types';
import exercisesImage from '../../assets/client-menu/exercises.webp';
import goalsImage from '../../assets/client-menu/goals.webp';
import assessmentImage from '../../assets/client-menu/assessment.webp';
import notesImage from '../../assets/client-menu/notes.webp';
import progressionImage from '../../assets/client-menu/progression.webp';
import nutritionImage from '../../assets/client-menu/nutrition.webp';

const MENU_IMAGES: Record<ClientSection,string> = {
  exercises:exercisesImage, goals:goalsImage, assessment:assessmentImage,
  notes:notesImage, progression:progressionImage, nutrition:nutritionImage
};
const HOME_ORDER: ClientSection[] = ['exercises','goals','assessment','notes','progression','nutrition'];

/** One order, label, icon and visual language for the roster and detail workspace. */
export const CLIENT_WORKSPACE_SECTIONS: { id: ClientSection; label: string; icon: LucideIcon }[] = [
  { id: 'exercises', label: 'Exercises', icon: Dumbbell },
  { id: 'assessment', label: 'Assessment', icon: ClipboardCheck },
  { id: 'progression', label: 'Progression', icon: LineChart },
  { id: 'goals', label: 'Goals', icon: Target },
  { id: 'notes', label: 'Notes', icon: StickyNote },
  { id: 'nutrition', label: 'Nutrition', icon: Utensils }
];

export const ClientWorkspaceNavigation: React.FC<{
  variant: 'tiles' | 'detail';
  activeSection?: ClientSection;
  onSelect: (section: ClientSection) => void;
}> = ({ variant, activeSection, onSelect }) => {
  const isDetail = variant === 'detail';
  return (
    <nav
      aria-label={isDetail ? 'Client workspace sections' : 'Client workspace actions'}
      data-client-workspace-navigation={variant}
      className={isDetail
        ? 'grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2 min-w-0 w-full'
        : 'pf-photo-menu grid min-w-0 w-full'}
    >
      {(isDetail?CLIENT_WORKSPACE_SECTIONS:HOME_ORDER.map(id=>CLIENT_WORKSPACE_SECTIONS.find(s=>s.id===id)!)).map(({ id, label, icon: Icon }) => {
        const active = isDetail && activeSection === id;
        return (
          <button
            key={id}
            type="button"
            aria-label={label}
            aria-current={active ? 'page' : undefined}
            data-client-workspace-action={!isDetail ? id : undefined}
            data-client-section-tab={isDetail ? id : undefined}
            onClick={() => onSelect(id)}
            className={`${isDetail?'pf-glass-button':'pf-photo-menu-button'} min-w-0 rounded-xl border flex items-center transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#B45309] ${isDetail
              ? 'min-h-[48px] px-2 py-2.5 gap-2 justify-center text-center'
              : 'min-h-[64px] px-3 py-2 gap-2 justify-start text-left'} ${active
              ? 'bg-[#FFC809] border-[#FFC809] text-[#111827] shadow-sm'
              : 'bg-[#111827] border-[#111827] text-white hover:bg-[#293241] hover:border-[#293241] active:bg-[#0B1220]'}`}
          >
            {!isDetail&&<img src={MENU_IMAGES[id]} alt="" aria-hidden="true" className="pf-photo-menu-image" width={672} height={294} />}
            {!isDetail&&<span aria-hidden="true" className="pf-photo-menu-shade"/>}
            <Icon aria-hidden="true" className={`${isDetail?'w-4 h-4':'pf-photo-menu-icon w-6 h-6'} shrink-0 ${active ? 'text-[#111827]' : 'text-[#FFC809]'}`} />
            <div className={isDetail?"min-w-0":"pf-photo-menu-label min-w-0"}>
              <div className={`font-semibold ${isDetail ? 'text-[13px] sm:text-sm leading-tight break-words' : 'pf-photo-menu-title text-sm break-words'} ${active ? 'text-[#111827]' : 'text-white'}`}>
                {label}
              </div>
            </div>
            {!isDetail&&<span aria-hidden="true" className="pf-photo-menu-arrow"><ChevronRight className="w-4 h-4"/></span>}
          </button>
        );
      })}
    </nav>
  );
};
