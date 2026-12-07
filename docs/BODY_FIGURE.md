# Body Assessment visualization

`BodyFigure.tsx` draws the figure for Assessment → Body map and movements.
`AnatomySurface.tsx` contains the original SVG material, clothing and facial
artwork. The views use the joint positions from `solve(view, pose)` in
`src/lib/bodyModel.ts`. Attach every animated contour to those joints and
preserve the measurement and clinical logic in the solver and Spectrum.
Keep saved posture, assessments and exercise data in their original paths.

## Anatomical rendering branch

`BodyFigure` uses the existing solver for joint markers, silhouette geometry,
range-comparison limbs and annotation pivots. `AnatomySurface.tsx` contains the
original SVG surface artwork for the two orthographic models. Both models use
the same axes and data. Selecting a model is view state and never edits a
client record. No 3D assets, network textures or WebGL are needed.

The movement canvas uses a larger viewBox to give raised limbs room. The
existing annotation viewBoxes still apply to figures with labels. The
`BodyLab` changes are presentation, model selection and accessible controls.
The posture and movement calculations, thresholds and reference ranges still
come from `src/lib/bodyModel.ts` and `src/lib/spectrum.ts`.

For a demo production build, run
`node e2e/anatomy.cjs dist visual-review chromium,webkit` after installing the
Playwright browser binaries. The output shows both models and the actual
exercise library using synthetic demo data. Playwright’s iPad profile checks
WebKit layouts and touch interaction. Qualification on an actual iPad remains
a separate visual check.
