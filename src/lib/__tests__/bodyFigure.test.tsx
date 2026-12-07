import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BodyFigure } from '../../components/BodyFigure';
import { MOVEMENTS, movementPose, postureToPose, solve } from '../bodyModel';

// Guard for redesigns of the human drawing: it must render for every pose the app uses.
describe('BodyFigure', () => {
  it('renders standing front and side', () => {
    for (const view of ['front', 'side'] as const) {
      const html = renderToStaticMarkup(<BodyFigure view={view} />);
      expect(html).toContain('<svg');
    }
  });
  it('renders every movement at start, middle and end of range', () => {
    for (const m of MOVEMENTS) {
      for (const view of ['front', 'side'] as const) {
        for (const f of [0, 0.5, 1]) {
          for (const side of ['L', 'R'] as const) {
            const html = renderToStaticMarkup(
              <BodyFigure view={view} pose={movementPose(m, view, m.normal * f, side)} ghost={movementPose(m, view, m.normal, side)} arcs={[{ center: [150, 120], fromDeg: 90, toDeg: 150, color: '#F59E0B', text: '45°' }]} labels={[{ at: [150, 120], text: 'Test', color: '#EF4444', side: 'left' }]} />
            );
            expect(html).toContain('<svg');
            expect(html).not.toContain('NaN');
          }
        }
      }
      // In each projection, the same limb endpoint must move when the range changes.
      for (const view of ['front', 'side'] as const) {
        for (const side of ['L', 'R'] as const) {
          const key = (joint: string) => view === 'front' ? `${joint}${side}` : joint;
          const before = solve(view, movementPose(m, view, 0, side)).p;
          const after = solve(view, movementPose(m, view, m.normal, side)).p;
          const from = before[key(m.end)];
          const to = after[key(m.end)];
          expect(from).toBeDefined();
          expect(to).toBeDefined();
          expect(Math.hypot(to[0] - from[0], to[1] - from[1])).toBeGreaterThan(0.1);
        }
      }
    }
  });
});

describe('Anatomy renderer parity', () => {
  function markers(html: string) {
    return Object.fromEntries([...html.matchAll(/data-solved-joint="([^"]+)"[^>]*>.*?<circle cx="([^"]+)" cy="([^"]+)"/g)]
      .map(([, joint, x, y]) => [joint, [Number(x), Number(y)]]));
  }

  it('keeps projected joints and both illustrated rigs coincident across the movement ranges', () => {
    for (const move of MOVEMENTS) {
      const samples = new Set([0, ...[30, 70, 90].filter(angle => angle <= move.normal), move.normal]);
      for (let angle = 5; angle < move.normal; angle += 5) samples.add(angle);
      for (const view of ['front', 'side'] as const) {
        for (const side of ['L', 'R'] as const) {
          for (const angle of samples) {
            const pose = movementPose(move, view, angle, side);
            const expected = Object.fromEntries(Object.entries(solve(view, pose).p)
              .filter(([name]) => !['head', 'neck', 'toe'].includes(name)));
            const draw = (model: 'male' | 'female') => renderToStaticMarkup(
              <BodyFigure model={model} view={view} pose={pose} showJoints />);
            const male = draw('male');
            const female = draw('female');
            expect(markers(male)).toEqual(expected);
            expect(markers(female)).toEqual(expected);
            expect(male.match(/data-attach="[^"]+" data-end="[^"]+"/g))
              .toEqual(female.match(/data-attach="[^"]+" data-end="[^"]+"/g));
            expect(male + female).not.toMatch(/NaN|Infinity|undefined/);
          }
        }
      }
    }
  });

  it('keeps asymmetric posture joint anchors in both views and keeps gradient IDs isolated', () => {
    for (const view of ['front', 'side'] as const) {
      const pose = postureToPose({ shoulderTilt: -3, pelvisTilt: 4, headTilt: 23, kneeValgusR: -5,
        kneeValgusL: 2, headForward: 7, roundedShoulders: 4, trunkLean: -2 }, view);
      const html = renderToStaticMarkup(<>
        <BodyFigure model="male" view={view} pose={pose} showJoints />
        <BodyFigure model="female" view={view} pose={pose} showJoints />
      </>);
      const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
      expect(ids.length).toBe(new Set(ids).size);
      const expected = Object.fromEntries(Object.entries(solve(view, pose).p)
        .filter(([name]) => !['head', 'neck', 'toe'].includes(name)));
      expect(markers(html)).toEqual(expected);
    }
  });
});

describe('Schematic visual boundary', () => {
  it('uses the clinical surface and no photographic plates in either view', () => {
    for (const model of ['male', 'female'] as const) {
      for (const view of ['front', 'side'] as const) {
        const html = renderToStaticMarkup(<BodyFigure view={view} model={model} />);
        expect(html).toContain('data-clinical-head');
        expect(html).toContain('data-schematic-anatomy');
        expect(html).not.toContain('data-photo-layer');
      }
    }
  });
});
