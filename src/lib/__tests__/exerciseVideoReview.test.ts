import { describe, expect, it } from 'vitest';
import { withoutFlaggedDemonstration, flaggedDemonstrations } from '../exerciseVideoReview';
import catalog from '../../data/exerciseCatalog.json';
import type { Exercise } from '../../types';
describe('reported incorrect exercise demonstrations', () => {
  it('suppresses only the exact flagged source and leaves original data intact', () => {
    for (const flagged of flaggedDemonstrations) {
      const exercise = catalog.find(e => e.id === flagged.id) ?? {
        ...catalog.find(e=>e.id==='cat-goblet-squat-236')!, id: flagged.id
      };
      const original = exercise as Exercise;
      const {video, ...rest} = original;
      expect(video?.src).toBe(flagged.src);
      expect(withoutFlaggedDemonstration(original)).toEqual(rest);
      expect(original.video).toEqual(video);
      const corrected = {...original,video:{...video!,src:'reviewed-replacement'}};
      expect(withoutFlaggedDemonstration(corrected)).toBe(corrected);
      const unrelated = {...original,id:'unrelated-exercise'};
      expect(withoutFlaggedDemonstration(unrelated)).toBe(unrelated);
    }
  });
});
