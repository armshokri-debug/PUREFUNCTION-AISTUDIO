import type { Exercise } from '../types';

export const EXERCISES_LIBRARY: Exercise[] = [
  {
    id: 'ex-9090-hip-lift',
    name: '90/90 Hip Lift',
    bodyPart: 'Hips',
    plane: 'Sagittal',
    equipment: 'Foam Roller',
    phase: 'Reposition',
    illustrationType: 'hip-lift',
    durationSec: 45,
    cues: [
      'Place heels flat on wall or low box with hips and knees at 90 degrees.',
      'Gently squeeze the foam roller between knees at 20% effort.',
      'Exhale fully through pursed lips for 5 seconds until lower ribs drop down.',
      'Dig heels down slightly to posteriorly tilt the pelvis (tailbone lifts 1 inch off floor; lower back stays grounded).',
      'Hold pelvic position and inhale quietly through the nose for 4 breath cycles.'
    ],
    breathingPattern: '4s nasal inhale · 6s full sighing exhale · 3s pause',
    whyItMatters:
      'Restores Zone of Apposition (ZOA) of the diaphragm and shifts the pelvis out of an anterior tilt / Left AIC pattern using proximal hamstring co-contraction.'
  },
  {
    id: 'ex-goblet-squat',
    name: 'Goblet Squat',
    bodyPart: 'Lower',
    plane: 'Sagittal',
    equipment: 'Dumbbell',
    phase: 'Integrate',
    illustrationType: 'goblet-squat',
    durationSec: 60,
    cues: [
      'Hold kettlebell or dumbbell vertically at sternum height with elbows tucked slightly forward.',
      'Exhale lightly to stack ribcage directly over pelvis before descending.',
      'Sit straight down between the hips while keeping full foot tripod contact (heel, base of 1st and 5th metatarsal).',
      'Drive vertically through mid-foot without losing ribcage stack at the turnaround.'
    ],
    breathingPattern: 'Inhale into posterior ribcage on descent · Exhale past sticking point',
    whyItMatters:
      'Anterior load acts as a counterbalance, promoting upright torso mechanics, deep hip internal rotation at the bottom, and symmetrical quad/glute loading.'
  },
  {
    id: 'ex-side-lying-clam',
    name: 'Side-lying Clam',
    bodyPart: 'Hips',
    plane: 'Frontal',
    equipment: 'Bodyweight',
    phase: 'Reposition',
    illustrationType: 'clam',
    durationSec: 40,
    cues: [
      'Lie on right side with back flat against a wall and hips flexed to 60 degrees.',
      'Shift top (left) knee slightly forward past the bottom knee to ensure pelvic neutrality.',
      'Lift the top knee while keeping feet together and prevent the pelvis from rolling backward.',
      'Pause 2 seconds at peak glute medius contraction before lowering with control.'
    ],
    breathingPattern: 'Exhale on abduction · Nasal inhale on eccentric return',
    whyItMatters:
      'Isolates posterior glute medius and external rotators in the frontal plane without lumbar spine extension or TFL compensation.'
  },
  {
    id: 'ex-active-hip-rotation',
    name: 'Active Hip Rotation',
    bodyPart: 'Hips',
    plane: 'Sagittal',
    equipment: 'Bodyweight',
    phase: 'Integrate',
    illustrationType: 'hip-rotation',
    durationSec: 50,
    cues: [
      'Start in quadruped (all-fours) with wrists under shoulders and knees under hips.',
      'Push the floor away to protract scapulae and maintain a neutral lumbar spine.',
      'Swivel the ankle outward to drive pure hip internal rotation without hiking the hip.',
      'Control the arc through end-range internal and external rotation for 8 slow reps.'
    ],
    breathingPattern: 'Continuous nasal breathing while maintaining abdominal wall tension',
    whyItMatters:
      'Directly addresses the 17% Left vs Right hip internal rotation asymmetry identified in Week 0 Range of Motion testing.'
  },
  {
    id: 'ex-romanian-deadlift',
    name: 'Romanian Deadlift',
    bodyPart: 'Lower',
    plane: 'Sagittal',
    equipment: 'Barbell',
    phase: 'Strength',
    illustrationType: 'rdl',
    durationSec: 60,
    cues: [
      'Stand tall with soft knees (15-degree bend) and lats engaged to keep bar against thighs.',
      'Translate hips straight back horizontally as if closing a car door with your glutes.',
      'Stop descent as soon as hip backward travel ceases (just below knee cap) — do not round lumbar spine.',
      'Push the floor away with full foot contact to return to tall lockout.'
    ],
    breathingPattern: 'Brace 360° on descent · forceful exhale past mid-shin',
    whyItMatters:
      'Builds eccentric hamstring length and high-force posterior chain capacity while reinforcing symmetrical hip hinge mechanics.'
  },
  {
    id: 'ex-all-fours-belly-lift',
    name: 'All-Fours Belly Lift',
    bodyPart: 'Core',
    plane: 'Sagittal',
    equipment: 'Bodyweight',
    phase: 'Reposition',
    illustrationType: 'belly-lift',
    durationSec: 45,
    cues: [
      'Position hands under shoulders and knees under hips with feet flat against a wall.',
      'Round upper back slightly into a quiet thoracic dome and tuck pelvis gently.',
      'Exhale fully to draw lower abdomen up away from the floor without holding breath.',
      'Maintain position while taking 4 silent nasal inhales into the upper back.'
    ],
    breathingPattern: '5s pursed-lip exhale · 3s pause · 4s posterior ribcage inhale',
    whyItMatters:
      'Inhibits overactive paraspinal extensors and recruits transverse abdominis and internal obliques for ribcage-pelvis integration.'
  },
  {
    id: 'ex-split-squat',
    name: 'Left AIC Split Squat',
    bodyPart: 'Lower',
    plane: 'Frontal',
    equipment: 'Dumbbell',
    phase: 'Strength',
    illustrationType: 'split-squat',
    durationSec: 55,
    cues: [
      'Set up in split stance with 80% of weight rooted through the front heel and mid-foot.',
      'Shift left hip slightly back into the socket so left zipper faces straight ahead.',
      'Drop back knee vertically toward the floor while keeping torso stacked over the pelvis.',
      'Drive straight up through the front inside heel without letting the knee cave medially.'
    ],
    breathingPattern: 'Nasal inhale on 3s lowering · Exhale on concentric drive',
    whyItMatters:
      'Trains single-leg stance stability (AFIR — Acetabular Femoral Internal Rotation) and eliminates bilateral strength compensation.'
  },
  {
    id: 'ex-landmine-press',
    name: 'Single-Arm Landmine Press',
    bodyPart: 'Upper',
    plane: 'Transverse',
    equipment: 'Barbell',
    phase: 'Strength',
    illustrationType: 'landmine-press',
    durationSec: 50,
    cues: [
      'Half-kneeling stance with opposite knee forward; stack ribs over pelvis.',
      'Press along the natural scapular plane (~30° angle) reaching cleanly at the top.',
      'Allow serratus anterior to upwardly rotate the scapula without shrugging the upper trap.',
      'Lower over 3 seconds keeping elbow tracking at 45 degrees from ribs.'
    ],
    breathingPattern: 'Exhale as you reach at top of press · Inhale on eccentric',
    whyItMatters:
      'Develops overhead pressing strength and serratus anterior recruitment while respecting shoulder flexion and internal rotation limits.'
  },
  {
    id: 'ex-wall-squat',
    name: 'Wall Supported Squat Hold',
    bodyPart: 'Lower',
    plane: 'Sagittal',
    equipment: 'Foam Roller',
    phase: 'Reposition',
    illustrationType: 'wall-squat',
    durationSec: 45,
    cues: [
      'Stand with sacrum and mid-back resting lightly against wall, feet 12 inches forward.',
      'Slide down to 60 degrees of knee flexion with foam roller between knees.',
      'Pull left knee slightly behind right knee (1 inch) to bias left hip internal rotation.',
      'Hold for 5 full breath cycles keeping heels heavy.'
    ],
    breathingPattern: 'Slow 4-6 cadence breathing throughout isometric hold',
    whyItMatters:
      'Isometric neuromuscular re-education for pelvis orientation and quadriceps/hamstring co-activation.'
  },
  {
    id: 'ex-pallof-press',
    name: 'Cable Pallof Press',
    bodyPart: 'Core',
    plane: 'Transverse',
    equipment: 'Cable / Band',
    phase: 'Performance',
    illustrationType: 'pallof-press',
    durationSec: 45,
    cues: [
      'Stand in athletic quarter-squat perpendicular to cable column.',
      'Press handle straight out from sternum and resist rotational pull for 3 full seconds.',
      'Keep shoulders and iliac crests squared straight ahead.',
      'Return hands to chest smoothly and repeat.'
    ],
    breathingPattern: 'Exhale during extended hold · Inhale as hands return to sternum',
    whyItMatters:
      'Trains transverse plane anti-rotation stiffness to protect spinal mechanics under asymmetric sport and daily loads.'
  }
];
