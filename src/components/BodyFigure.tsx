/**
 * The human drawing for Assessment › Body map.
 * Safe to redesign (e.g. in AI Studio) — read docs/BODY_FIGURE.md first:
 * keep the props, follow solve(view, pose) joints, keep the viewBox.
 */
import React, { useId } from 'react';
import { AnatomyBackdrop, AnatomyLighting, type AnatomyModel } from './AnatomySurface';
import { PhotoAnatomy, photoFloor } from './PhotoAnatomy';
import { Pose, Pt, View, solve } from '../lib/bodyModel';
import { LABEL_VIEWBOX_FRONT, LABEL_VIEWBOX_SIDE, PlacedLabel, layoutLabels } from '../lib/labelLayout';

export interface FigureLabel {
  at: Pt;
  text: string;
  color: string;
  /** which side of the figure the tag sits on */
  side: 'left' | 'right';
  dy?: number;
  onClick?: () => void;
}

export interface FigureLine {
  a: Pt;
  b: Pt;
  color: string;
  dashed?: boolean;
  width?: number;
}

export interface FigureArc {
  center: Pt;
  fromDeg: number; // screen angle in degrees (0 = +x, 90 = down)
  toDeg: number;
  color: string;
  r?: number;
  guide?: { radius: number; endDeg: number };
  text?: string;
}

const OUTLINE = '#382c29';
const FILL = '#b88e77';

const f1 = (n: number) => n.toFixed(1);
const P = (p: Pt) => `${f1(p[0])},${f1(p[1])}`;

function RangeGuide({ arc }: { arc: FigureArc & { guide: NonNullable<FigureArc['guide']> } }) {
  const { center, fromDeg, toDeg, guide } = arc;
  const point = (angle: number, radius: number): Pt => {
    const radians = angle * Math.PI / 180;
    return [center[0] + Math.cos(radians) * radius, center[1] + Math.sin(radians) * radius];
  };
  const fullSweep = guide.endDeg - fromDeg;
  const first = point(fromDeg, guide.radius);
  const last = point(guide.endDeg, guide.radius);
  const measured = point(toDeg, guide.radius);
  const label = point(toDeg, guide.radius + 22);
  return (
    <g data-range-guide="" pointerEvents="none">
      <path d={`M${P(first)} A${guide.radius},${guide.radius} 0 ${Math.abs(fullSweep) > 180 ? 1 : 0} ${fullSweep > 0 ? 1 : 0} ${P(last)}`}
        fill="none" stroke="#ffd442" strokeOpacity=".64" strokeWidth="1.25" />
      {Array.from({ length: 10 }, (_, index) => {
        const angle = fromDeg + fullSweep * index / 9;
        const [x1, y1] = point(angle, guide.radius - (index % 3 === 0 ? 7 : 4));
        const [x2, y2] = point(angle, guide.radius);
        return <line key={index} x1={x1} x2={x2} y1={y1} y2={y2} stroke="#ffd442" strokeOpacity=".82" />;
      })}
      <line x1={center[0]} y1={center[1]} x2={measured[0]} y2={measured[1]} stroke="#ffda54" strokeWidth="1.4" />
      <circle cx={center[0]} cy={center[1]} r="4" fill="#ffda54" stroke="#3b2b14" strokeWidth="1" />
      <circle cx={measured[0]} cy={measured[1]} r="3" fill="#ffda54" />
      <text x={label[0]} y={label[1]} fill="#ffdc54" fontSize="22" fontWeight="800" textAnchor="middle"
        stroke="#171a21" strokeWidth="3" paintOrder="stroke">{arc.text}</text>
    </g>
  );
}

/** Articulated anatomical illustration. The pose and its overlays share one solver. */
type BodyFigureProps = {
  view: View;
  pose?: Pose;
  ghost?: Pose;
  ghostKeys?: string[];
  dots?: Record<string, string>;
  onDotClick?: (jointKey: string) => void;
  showJoints?: boolean;
  lines?: FigureLine[];
  arcs?: FigureArc[];
  labels?: FigureLabel[];
  plumb?: boolean;
  className?: string;
  title?: string;
  model?: AnatomyModel;
};

export const BodyFigure = React.memo(function BodyFigure({
  view,
  pose,
  ghost,
  ghostKeys,
  dots,
  onDotClick,
  showJoints,
  lines,
  arcs,
  labels,
  plumb,
  className,
  title,
  model = 'male'
}: BodyFigureProps) {
  const id = 'anatomy-' + useId();
  const j = solve(view, pose);
  const g = ghost ? solve(view, ghost) : null;

  const stanceAnkle = view === 'side' ? photoFloor(j, pose) : undefined;
  const referenceLimbs = ghostKeys ?? (view === 'front'
    ? ['uaL', 'faL', 'uaR', 'faR', 'thL', 'shL', 'thR', 'shR'] : ['ua', 'fa', 'th', 'sh']);

  const isForeshortenedMove =
    (view === 'front' &&
      (pose?.hipFlexL != null ||
        pose?.hipFlexR != null ||
        pose?.shFlexL != null ||
        pose?.shFlexR != null ||
        pose?.shRotL != null ||
        pose?.shRotR != null)) ||
    (view === 'side' && (pose?.shAbd != null || pose?.hipAbd != null || (pose?.seated && pose?.hipRot != null)));

  const arcPath = (a: FigureArc) => {
    const r = a.r ?? 34;
    const p = (deg: number): Pt => [
      a.center[0] + r * Math.cos((deg * Math.PI) / 180),
      a.center[1] + r * Math.sin((deg * Math.PI) / 180)
    ];
    let d = a.toDeg - a.fromDeg;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;

    // Front-view 90/90 shoulder rotation: forearm rotates down (+IR) or up (-ER) from horizontal 0° at the elbow
    if (view === 'front' && (pose?.shRotL != null || pose?.shRotR != null)) {
      const rotVal = pose?.shRotL ?? pose?.shRotR ?? 0;
      const isLeft = a.center[0] >= 150;
      const baseDeg = isLeft ? 180 : 0;
      const sweep = (isLeft ? -1 : 1) * Math.sign(rotVal || 1) * Math.min(Math.abs(rotVal), 90);
      const rUse = Math.min(r, 38);
      const pR = (deg: number): Pt => [
        a.center[0] + rUse * Math.cos((deg * Math.PI) / 180),
        a.center[1] + rUse * Math.sin((deg * Math.PI) / 180)
      ];
      const s = pR(baseDeg);
      const e = pR(baseDeg + sweep);
      return {
        d:
          Math.abs(sweep) < 0.5
            ? `M${a.center[0]},${a.center[1]} L${s[0]},${s[1]}`
            : `M${a.center[0]},${a.center[1]} L${s[0]},${s[1]} A${rUse},${rUse} 0 0 ${sweep > 0 ? 1 : 0} ${e[0]},${e[1]} Z`,
        mid: pR(baseDeg + sweep * 0.55)
      };
    }

    // When a movement is foreshortened along its own vertical line (hip-flex, slr, shoulder-flex in front;
    // shoulder-abd, hip-abd, seated hip-ir/er in side), display a clear perspective wedge showing the angle from 0° (down).
    if (isForeshortenedMove && Math.abs(d) < 18) {
      const degNum = a.text ? parseFloat(a.text) : 0;
      const sideSign =
        view === 'front'
          ? a.center[0] >= 150
            ? 1
            : -1
          : pose?.seated && (pose?.hipRot ?? 0) < 0
            ? -1
            : 1;
      const sweep = -sideSign * Math.min(Math.max(degNum, 0), 155);
      const s = p(90);
      const e = p(90 + sweep);
      return {
        d:
          Math.abs(sweep) < 0.5
            ? `M${a.center[0]},${a.center[1]} L${s[0]},${s[1]}`
            : `M${a.center[0]},${a.center[1]} L${s[0]},${s[1]} A${r},${r} 0 0 ${sweep > 0 ? 1 : 0} ${e[0]},${e[1]} Z`,
        mid: p(90 + sweep * 0.55)
      };
    }

    const s = p(a.fromDeg),
      e = p(a.fromDeg + d);
    return {
      d: `M${a.center[0]},${a.center[1]} L${s[0]},${s[1]} A${r},${r} 0 0 ${d > 0 ? 1 : 0} ${e[0]},${e[1]} Z`,
      mid: p(a.fromDeg + d / 2)
    };
  };

  const placedLabels = labels?.length ? layoutLabels(labels, { view }) : [];

  const tag = (l: PlacedLabel, i: number) => (
    <g
      key={i}
      onClick={l.onClick}
      className={l.onClick ? 'cursor-pointer' : undefined}
      role={l.onClick ? 'button' : undefined}
      aria-label={l.onClick ? l.text : undefined}
      tabIndex={l.onClick ? 0 : undefined}
      onKeyDown={l.onClick ? (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); l.onClick?.(); }
      } : undefined}
    >
      <line x1={l.jointX} y1={l.jointY} x2={l.lineX} y2={l.lineY} stroke={l.color} strokeWidth={1.5} />
      <circle cx={l.jointX} cy={l.jointY} r={3} fill={l.color} />
      <rect x={l.x} y={l.y} width={l.width} height={l.height} rx={l.height / 2} fill={l.color} />
      <text
        x={l.x + l.width / 2}
        y={l.centerY + 4}
        fontSize={11}
        fontWeight={700}
        textAnchor="middle"
        fill={l.color === '#F59E0B' || l.color === '#FFC809' ? '#111827' : '#fff'}
      >
        {l.text}
      </text>
    </g>
  );

  const labeledViewBox = view === 'side' ? LABEL_VIEWBOX_SIDE : LABEL_VIEWBOX_FRONT;
  const [labelX, , labelWidth] = labeledViewBox.split(' ');
  const armMayReachOverhead = [pose?.shFlex, pose?.shFlexL, pose?.shFlexR,
    pose?.shAbd, pose?.shAbdL, pose?.shAbdR].some(angle => angle != null);
  const svgViewBox = placedLabels.length
    ? `${labelX} -40 ${labelWidth} 640`
    : view === 'front'
      ? armMayReachOverhead ? '-155 -125 610 730' : '-80 -60 460 665'
      : armMayReachOverhead ? '-110 -125 610 730'
        : pose?.hipFlex != null && !pose.kneeFlex ? '-92 -32 560 632' : '-110 -65 610 670';

  return (
    <svg viewBox={svgViewBox} className={`overflow-hidden ${className ?? ''}`} role={onDotClick ? 'group' : 'img'}
      aria-label={title ?? 'Body model'} data-anatomy-model={model} data-anatomy-view={view}>
      <AnatomyLighting id={id} />
      <AnatomyBackdrop id={id} center={stanceAnkle ? stanceAnkle[0] + 8 : undefined} floor={stanceAnkle ? stanceAnkle[1] + 18 : 548} />
      {pose?.seated || (view === 'side' && pose?.hipFlex != null && (pose?.kneeFlex ?? 0) > 0) ? (
        view === 'front' ? (
          <g aria-label="Examination stool">
            <ellipse cx={150} cy={488} rx={82} ry={8} fill={`url(#${id}-floor)`} />
            {/* Stool legs & footrest in the same clean outline/fill style */}
            <line x1={102} y1={330} x2={90} y2={484} stroke={OUTLINE} strokeWidth={3.2} strokeLinecap="round" />
            <line x1={198} y1={330} x2={210} y2={484} stroke={OUTLINE} strokeWidth={3.2} strokeLinecap="round" />
            <line x1={150} y1={330} x2={150} y2={486} stroke={OUTLINE} strokeWidth={2.8} strokeLinecap="round" />
            <line x1={96} y1={426} x2={204} y2={426} stroke={OUTLINE} strokeWidth={2.4} strokeLinecap="round" />
            {/* Wide stool seat directly under pelvis */}
            <rect
              x={70}
              y={314}
              width={160}
              height={18}
              rx={9}
              fill={FILL}
              stroke={OUTLINE}
              strokeWidth={1.8}
            />
          </g>
        ) : (
          <g aria-label="Examination stool">
            <ellipse cx={155} cy={488} rx={82} ry={8} fill={`url(#${id}-floor)`} />
            <line x1={116} y1={334} x2={106} y2={484} stroke={OUTLINE} strokeWidth={3.2} strokeLinecap="round" />
            <line x1={184} y1={334} x2={194} y2={484} stroke={OUTLINE} strokeWidth={3.2} strokeLinecap="round" />
            <line x1={150} y1={334} x2={150} y2={486} stroke={OUTLINE} strokeWidth={2.8} strokeLinecap="round" />
            <line x1={110} y1={426} x2={190} y2={426} stroke={OUTLINE} strokeWidth={2.4} strokeLinecap="round" />
            <rect
              x={98}
              y={318}
              width={108}
              height={16}
              rx={8}
              fill={FILL}
              stroke={OUTLINE}
              strokeWidth={1.8}
            />
          </g>
        )
      ) : (
        null
      )}
      {plumb && (
        <line
          x1={view === 'front' ? 150 : j.p.an[0] + 4}
          y1={10}
          x2={view === 'front' ? 150 : j.p.an[0] + 4}
          y2={548}
          stroke="#9CA3AF"
          strokeDasharray="3 6"
        />
      )}
      {g && referenceLimbs.length > 0 && (
        <g opacity={0.32} data-reference-limb="">
          <PhotoAnatomy model={model} view={view} joints={g} pose={ghost} only={referenceLimbs} />
        </g>
      )}

      <PhotoAnatomy model={model} view={view} joints={j} pose={pose} />

      {view === 'side' && pose?.shRot != null && (
        <g>
          {/* Horizontal 0° starting line from elbow forward */}
          <line
            x1={j.p.el[0]}
            y1={j.p.el[1]}
            x2={j.p.el[0] + 92}
            y2={j.p.el[1]}
            stroke="#9CA3AF"
            strokeWidth={1.4}
            strokeDasharray="4 4"
            strokeLinecap="round"
          />
        </g>
      )}

      {lines?.map((l, i) => (
        <line
          key={i}
          x1={l.a[0]}
          y1={l.a[1]}
          x2={l.b[0]}
          y2={l.b[1]}
          stroke={l.color}
          strokeWidth={l.width ?? 2.4}
          strokeDasharray={l.dashed ? '4 4' : undefined}
          strokeLinecap="round"
        />
      ))}
      {arcs?.map((a, i) => {
        const { d, mid } = arcPath(a);
        return (
          <g key={i}>
            <path d={d} fill={a.color} fillOpacity={0.16} stroke={a.color} strokeWidth={1.6} />
            {a.guide && <RangeGuide arc={{ ...a, guide: a.guide }} />}
            {a.text && !a.guide && (
              <text
                x={mid[0]}
                y={mid[1]}
                dy={4}
                fontSize={19}
                fontWeight={800}
                textAnchor="middle"
                fill={a.color}
                stroke="#151820"
                strokeWidth={3}
                paintOrder="stroke"
              >
                {a.text}
              </text>
            )}
          </g>
        );
      })}
      {(showJoints || dots) &&
        Object.entries(j.p)
          .filter(([k]) => k !== 'head' && k !== 'neck' && k !== 'toe')
          .map(([k, p]) => {
            const c = dots?.[k];
            if (!showJoints && !c) return null;
            const clickable = !!(c && onDotClick);
            return (
              <g
                key={k}
                data-solved-joint={k}
                role={clickable ? 'button' : undefined}
                tabIndex={clickable ? 0 : undefined}
                aria-label={clickable ? `Inspect joint ${k}` : undefined}
                onKeyDown={clickable ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onDotClick?.(k); }
                } : undefined}
                onClick={clickable ? () => onDotClick?.(k) : undefined}
                className={clickable ? 'cursor-pointer' : undefined}
              >
                {clickable && <circle cx={p[0]} cy={p[1]} r={14} fill="transparent" />}
                {c && <circle cx={p[0]} cy={p[1]} r={9} fill={c} fillOpacity={0.28} stroke={c} strokeWidth={1.4} />}
                <circle cx={p[0]} cy={p[1]} r={c ? 4.3 : 2.4} fill={c ? '#fff2d6' : '#f0d7b6'} stroke={c ?? '#372d25'} strokeWidth={1.3} />
              </g>
            );
          })}
      {placedLabels.map(tag)}
    </svg>
  );
});
