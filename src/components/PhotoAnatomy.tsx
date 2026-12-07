import React, { useId } from 'react';
import { PhotoJointMesh } from './PhotoJointMesh';
import { type Joints, type Pose, type Pt, type View } from '../lib/bodyModel';
import { type AnatomyModel } from './AnatomySurface';
import calibration from '../assets/anatomy/photo/calibration.json';
import maleFront from '../assets/anatomy/photo/male-front.webp';
import maleSide from '../assets/anatomy/photo/male-side.webp';
import femaleFront from '../assets/anatomy/photo/female-front.webp';
import femaleSide from '../assets/anatomy/photo/female-side.webp';

const sources = {
  'male-front': maleFront, 'male-side': maleSide,
  'female-front': femaleFront, 'female-side': femaleSide,
};

interface Plate {
  rect: number[];
  a: number[];
  b: number[];
}
interface Layer {
  key: string;
  plate: string;
  a: Pt;
  b: Pt;
  part: string;
  far?: boolean;
  rigid?: 'profile' | 'standingFoot' | 'raisedFoot';
}

const at = (p: Pt, dx: number, dy: number): Pt => [p[0] + dx, p[1] + dy];

function supportPose(j: Joints, pose: Pose) {
  const { hip, kn, an } = j.p;
  const hipFlex = pose.hipFlex != null;
  const bent = hipFlex && (pose.kneeFlex ?? 0) > 0;
  const grounded = hipFlex || pose.grounded;
  const farHip = at(hip, -7, -2);
  const farKnee = bent ? at(farHip, 104, 6)
    : grounded ? at(farHip, 0, 122)
    : j.limbs.find(limb => limb.key === 'thF')?.b ?? at(kn, -7, -2);
  const farAnkle = grounded ? at(farKnee, 0, 114) : j.feet[0].a;
  return { farHip, farKnee, farAnkle, farToe: grounded ? at(farAnkle, 34, 6) : j.feet[0].b };
}

export function photoFloor(j: Joints, pose: Pose = {}): Pt {
  const { farAnkle } = supportPose(j, pose);
  return farAnkle[1] > j.p.an[1] ? farAnkle : j.p.an;
}

const parts: Record<string, string> = { ua: 'upperArm', fa: 'forearm', th: 'thigh', sh: 'calf' };

function layers(view: View, j: Joints, pose: Pose): Layer[] {
  const p = j.p;
  const torso: Layer = { key: 'torso', plate: 'torso', a: view === 'side' ? p.hip :
    [(p.hipL[0] + p.hipR[0]) / 2, (p.hipL[1] + p.hipR[1]) / 2], b: p.neck, part: 'torso' };
  const head: Layer = { key: 'head', plate: 'head', a: p.neck, b: p.head, part: 'head', rigid: 'profile' };
  const limbs = j.limbs.filter(limb => limb.key !== 'neck' && !limb.far).map(limb => ({
    ...limb, plate: limb.key, part: parts[limb.key.slice(0, 2)],
  }));
  if (view === 'front') {
    const legs = limbs.filter(limb => limb.part === 'thigh' || limb.part === 'calf');
    const arms = limbs.filter(limb => limb.part === 'upperArm' || limb.part === 'forearm');
    return [torso, ...legs, ...j.feet.map((foot, i) => ({
      ...foot, key: i ? 'footR' : 'footL', plate: i ? 'footR' : 'footL', part: 'foot',
    })), ...arms, head];
  }
  const { farHip, farKnee, farAnkle, farToe } = supportPose(j, pose);
  const bent = pose.hipFlex != null && (pose.kneeFlex ?? 0) > 0;
  const raised = pose.hipFlex != null || !!pose.seated;
  const farArms = j.limbs.filter(limb => limb.far && /^(ua|fa)/.test(limb.key));
  const passiveFarArms = pose.shFlex != null || pose.shRot != null || bent;
  const farShoulder = farArms[0].a;
  const farElbow = at(farShoulder, bent ? -8 : 6, 84);
  const nearFoot = j.feet[1];
  // In hip-flexion poses the toes travel with the shin. The ankle assessment
  // continues to use the solver's planted foot unchanged.
  const shinAngle = Math.atan2(p.an[0] - p.kn[0], p.an[1] - p.kn[1]);
  const footEnd = raised
    ? at(p.an, 34 * Math.cos(shinAngle) + 6 * Math.sin(shinAngle),
      -34 * Math.sin(shinAngle) + 6 * Math.cos(shinAngle))
    : at(nearFoot.a, 34, 15 + nearFoot.b[1] - nearFoot.a[1] - 6);
  return [
    ...farArms.map((limb, i) => ({
      ...limb, plate: limb.key.slice(0, 2), part: parts[limb.key.slice(0, 2)],
      a: passiveFarArms && i ? farElbow : limb.a,
      b: passiveFarArms ? (i ? at(farElbow, bent ? 22 : 14, bent ? 62 : 74) : farElbow) : limb.b,
    })),
    { key: 'thF', plate: 'th', a: farHip, b: farKnee, part: 'thigh', far: true },
    { key: 'shF', plate: 'sh', a: farKnee, b: farAnkle, part: 'calf', far: true },
    { key: 'footF', plate: 'foot', a: farAnkle, b: at(farToe, 0, 9), part: 'foot', far: true, rigid: 'standingFoot' },
    torso,
    ...limbs.filter(limb => limb.key === 'th' || limb.key === 'sh'),
    { key: 'foot', plate: 'foot', a: nearFoot.a, b: footEnd, part: 'foot', rigid: raised ? 'raisedFoot' : 'standingFoot' },
    ...limbs.filter(limb => limb.key === 'ua' || limb.key === 'fa'),
    head,
  ];
}

/** Photo-space to solver-space. The bone endpoints map exactly at any projection. */
export function photographTransform(source: Pick<Plate, 'a' | 'b'>, a: Pt, b: Pt, scale: number, rigid = false) {
  const [sx, sy] = [source.b[0] - source.a[0], source.b[1] - source.a[1]];
  const length = Math.hypot(sx, sy);
  const [ux, uy] = [sx / length, sy / length];
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const projected = Math.hypot(dx, dy);
  const [vx, vy] = projected > 1e-8 ? [dx / projected, dy / projected] : [ux, uy];
  // A nearly edge-on limb still needs a visible joint cap. The center remains fixed.
  const along = rigid ? scale : Math.max(projected / length, 0.001);
  const m00 = vx * ux * along + vy * uy * scale;
  const m10 = vy * ux * along - vx * uy * scale;
  const m01 = vx * uy * along - vy * ux * scale;
  const m11 = vy * uy * along + vx * ux * scale;
  return [m00, m10, m01, m11, a[0] - m00 * source.a[0] - m01 * source.a[1],
    a[1] - m10 * source.a[0] - m11 * source.a[1]];
}

export function PhotoAnatomy({ model, view, joints, pose = {}, only }: {
  model: AnatomyModel;
  view: View;
  joints: Joints;
  pose?: Pose;
  only?: string[];
}) {
  const id = useId();
  const key = `${model}-${view}` as const;
  const atlas = calibration[key];
  const photos: Record<string, Plate> = atlas.pieces;
  const chain = layers(view, joints, pose);
  const draw = chain.filter(layer => !only || only.includes(layer.key)
    || (layer.part === 'foot' && only.includes(layer.key.replace('foot', 'sh'))));
  const scale = 1;
  const connected = (layer: Layer, atStart: boolean) => {
    const [start, end] = atStart ? [layer.a, 'b'] as const : [layer.b, 'a'] as const;
    return chain.find(other => other.key !== layer.key && other.part !== 'torso' && other.part !== 'head'
      && Math.hypot(start[0] - other[end][0], start[1] - other[end][1]) < 0.0001);
  };
  const bend = (layer: Layer, other?: Layer) => {
    if (!other) return 0;
    const [ax, ay] = [layer.b[0] - layer.a[0], layer.b[1] - layer.a[1]];
    const [bx, by] = [other.b[0] - other.a[0], other.b[1] - other.a[1]];
    const lengths = Math.hypot(ax, ay) * Math.hypot(bx, by);
    return lengths > 1e-4 ? .35 * (ax * by - ay * bx) / lengths : 0;
  };
  return <g aria-hidden="true" data-photo-anatomy={key}>
    {draw.map(layer => {
      const photo = photos[layer.plate];
      const [x, y, width, height] = photo.rect;
      const source = layer.rigid === 'profile' ? { ...photo, b: [photo.a[0], photo.b[1]] }
        : layer.rigid === 'raisedFoot' ? { ...photo, b: [photo.b[0], photo.a[1] + 8] } : photo;
      const transform = photographTransform(source, layer.a, layer.b, scale, Boolean(layer.rigid));
      const blend = layer.part === 'thigh' ? 13
        : ['forearm', 'calf', 'foot'].includes(layer.part) ? 9 : 0;
      const seam = `${id}-${layer.key}-join`;
      const [ax, ay] = photo.a;
      const dx = photo.b[0] - ax;
      const dy = photo.b[1] - ay;
      const span = Math.hypot(dx, dy);
      const entry = bend(layer, connected(layer, true));
      const exit = bend(layer, connected(layer, false));
      const photoImage = <image href={sources[key]} x={-x} y={-y} width={atlas.size[0]} height={atlas.size[1]} />;
      const skin = !layer.rigid && layer.part !== 'torso' && Math.abs(entry) + Math.abs(exit) > .05
        ? <PhotoJointMesh id={`${seam}-mesh`} a={[ax, ay]} b={[photo.b[0], photo.b[1]]}
            width={width} height={height} entry={entry} exit={exit}>{photoImage}</PhotoJointMesh>
        : photoImage;
      return <g key={layer.key} transform={`matrix(${transform.join(' ')})`}
        data-photo-layer={layer.key} data-rigid={layer.rigid} data-source-anchor={source.a.join(',')} data-source-end={source.b.join(',')}
        data-surface-part={layer.part} data-attach={layer.a.join(',')} data-end={layer.b.join(',')}
        style={layer.far ? { filter: 'brightness(.65)' } : undefined}>
        <svg width={width} height={height} overflow="hidden" focusable="false">
          {blend > 0
              ? <g>
                  <defs>
                    <linearGradient id={`${seam}-fade`} gradientUnits="userSpaceOnUse"
                      x1={ax - blend * dx / span} y1={ay - blend * dy / span} x2={ax} y2={ay}>
                      <stop stopColor="white" stopOpacity=".16" />
                      <stop offset="1" stopColor="white" />
                    </linearGradient>
                    <mask id={seam} maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
                      <rect width={width} height={height} fill={`url(#${seam}-fade)`} />
                    </mask>
                  </defs>
                  <g mask={`url(#${seam})`}>{skin}</g>
                </g>
              : skin}
        </svg>
      </g>;
    })}
  </g>;
}
