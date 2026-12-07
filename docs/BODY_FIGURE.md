# Body Assessment visualization

`BodyFigure.tsx` gets its joint markers, movement guides and annotations from
`solve(view, pose)` in `src/lib/bodyModel.ts`. Measured and full-range poses
run through the same solver and renderer. Assessment calculations and the
Spectrum remain authoritative.

`PhotoAnatomy.tsx` maps the photo-space joint anchors in
`src/assets/anatomy/photo/calibration.json` onto the projected solver joints.
The four WebP atlases use the approved male and female assessment references
and the isolated side plates from the approved `PF-Photo-Motion-Refined.html`
prototype. Each crop has a source origin and endpoint. The head uses a rigid
transform around the neck. The browser only requests the atlases shown in
the active views. Measurement guides stay in the overlay layer.

The exercise fallback uses the approved Library art for the six represented
muscle groups and the existing scalable artwork for other groups. Uploaded
images and selected video frames continue to take priority.

Run `node e2e/anatomy.cjs dist visual-review chromium,webkit` against a demo
production build. The CI job checks both desktop engines, Chromium mobile
and the WebKit iPad profile. Setting `PF_ANATOMY_CAPTURE=1` also captures
a local straight-leg-raise sequence through the actual timeline control.
The WebKit iPad profile does not replace visual acceptance on a physical iPad.
