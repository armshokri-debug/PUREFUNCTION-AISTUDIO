import exerciseCover from '../../assets/client-menu/exercises.webp';
import assessmentCover from '../../assets/client-menu/assessment.webp';
import goalCover from '../../assets/client-menu/goals.webp';

// Bundled local decorative photographs; the existing HD artwork is a fallback
// until the approved new cover assets are added to the branch.
const photos = import.meta.glob('../../assets/workspace-covers/*.webp', { eager: true, query: '?url', import: 'default' }) as Record<string,string>;
const cover = (name: string, fallback: string) => photos['../../assets/workspace-covers/'+name+'.webp'] ?? fallback;
export const libraryCover = cover('library-barbell', exerciseCover);
export function templateCover(name: string) {
  if (/shoulder|rotator/i.test(name)) return cover('shoulder', assessmentCover);
  if (/volley|jump|sport|power/i.test(name)) return cover('jump', goalCover);
  if (/posture|back|mobility|stability|rehab|pain/i.test(name)) return cover('posture', assessmentCover);
  return exerciseCover;
}
