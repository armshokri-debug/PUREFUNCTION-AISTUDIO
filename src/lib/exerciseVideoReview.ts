import type { Exercise } from '../types';

// Preserve original exercise IDs, prescription, cues, and all stored edits.
// Only hide the specifically reported incorrect source mapping (or the clearly
// suspicious imported Goblet Squat alias). A replacement must be reviewed
// visually and gets its own source ID; a title or a shared link is not proof.
export const flaggedDemonstrations = [
  {
    "id": "cat-90-90-back-leg-external-rotation-064",
    "kind": "youtube",
    "src": "FpUbWnczSB0"
  },
  {
    "id": "cat-cable-face-pull-177",
    "kind": "youtube",
    "src": "rIpWyPV45PU"
  },
  {
    "id": "cat-dumbbell-step-up-220",
    "kind": "youtube",
    "src": "_ZH9qxVggPg"
  },
  {
    "id": "cat-landmine-single-arm-row-272",
    "kind": "youtube",
    "src": "36woeKuHAVk"
  },
  {
    "id": "cat-one-arm-dumbbell-row-285",
    "kind": "youtube",
    "src": "AOZVa-_d_jY"
  },
  {
    "id": "cat-seated-calf-raise-329",
    "kind": "youtube",
    "src": "uRyk_ZN2ya0"
  },
  {
    "id": "cat-goblet-squat-236",
    "kind": "youtube",
    "src": "CcpnZqMsu7o"
  },
  {
    "id": "ex-goblet-squat",
    "kind": "youtube",
    "src": "CcpnZqMsu7o"
  }
] as const;

export function withoutFlaggedDemonstration(exercise: Exercise): Exercise {
  if (!exercise.video || !flaggedDemonstrations.some(entry =>
    entry.id === exercise.id && entry.kind === exercise.video?.kind && entry.src === exercise.video?.src)) return exercise;
  const { video: _video, ...rest } = exercise;
  return rest;
}
