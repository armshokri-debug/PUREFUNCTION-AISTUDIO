import React, { useEffect, useRef, useState } from 'react';
import { Play, VideoOff } from 'lucide-react';
import type { Exercise, ExerciseVideo } from '../types';
import { muscleGroupOf, type MuscleGroup } from '../lib/exerciseSearch';
import { thumbnailUrl } from '../lib/media';
import { loadVideoFile } from '../lib/videoStore';
import { videoUrl } from '../cloud/videos';

import hipsArtwork from '../assets/anatomy/photo/library-hips.webp';
import coreArtwork from '../assets/anatomy/photo/library-core.webp';
import quadsArtwork from '../assets/anatomy/photo/library-quads.webp';
import glutesArtwork from '../assets/anatomy/photo/library-glutes.webp';
import shouldersArtwork from '../assets/anatomy/photo/library-shoulders.webp';
import tricepsArtwork from '../assets/anatomy/photo/library-triceps.webp';

const approvedArtwork: Partial<Record<MuscleGroup, string>> = {
  'Hips & Adductors': hipsArtwork,
  'Core': coreArtwork,
  'Quads': quadsArtwork,
  'Glutes': glutesArtwork,
  'Shoulders': shouldersArtwork,
  'Triceps': tricepsArtwork,
};

const regions: Record<MuscleGroup, string[]> = {
  Chest: ['M37 28 Q46 25 49 31 L49 40 Q39 44 34 36Z','M63 28 Q54 25 51 31 L51 40 Q61 44 66 36Z'],
  Back: ['M35 29 Q50 20 65 29 L60 48 L50 53 L40 48Z'],
  Shoulders: ['M28 27 Q36 22 39 31 L32 40 L24 37Z','M72 27 Q64 22 61 31 L68 40 L76 37Z'],
  Biceps: ['M26 39 Q31 37 33 42 L29 54 L23 53Z','M74 39 Q69 37 67 42 L71 54 L77 53Z'],
  Triceps: ['M23 38 L29 41 L25 54 L19 52Z','M77 38 L71 41 L75 54 L81 52Z'],
  Quads: ['M40 64Q46 64 48 69Q48 80 44 87Q42 90 38 86Q35 76 40 64Z','M60 64Q54 64 52 69Q52 80 56 87Q58 90 62 86Q65 76 60 64Z'],
  Hamstrings: ['M38 66Q43 63 48 69Q48 79 44 86Q38 88 37 81Q35 72 38 66Z','M62 66Q57 63 52 69Q52 79 56 86Q62 88 63 81Q65 72 62 66Z'],
  Glutes: ['M36 56 Q43 53 49 59 L49 66 Q39 69 35 62Z','M64 56 Q57 53 51 59 L51 66 Q61 69 65 62Z'],
  Calves: ['M38 88 L46 88 L44 104 L36 105Z','M62 88 L54 88 L56 104 L64 105Z'],
  'Hips & Adductors': ['M36 50 L44 56 L40 67 L32 59Z','M64 50 L56 56 L60 67 L68 59Z','M46 66Q49 68 48 74L44 83L43 76Z','M54 66Q51 68 52 74L56 83L57 76Z'],
  Core: ['M41 39Q50 42 59 39Q60 48 57 54L50 59L43 54Q40 48 41 39Z'],
  'Full Body': ['M35 27 Q50 21 65 27 L60 52 L65 63 L62 83 L57 103 L53 103 L50 69 L47 103 L43 103 L38 83 L35 63 L40 52Z','M27 31 L33 36 L24 60 L19 58Z','M73 31 L67 36 L76 60 L81 58Z'],
  'Mobility & Breathing': ['M40 31 Q33 40 39 48 L48 47 L48 31Z','M60 31 Q67 40 61 48 L52 47 L52 31Z']
};
const rear = new Set<MuscleGroup>(['Back','Triceps','Hamstrings','Glutes','Calves']);

const coverBody = 'M43 19Q42 18 42 13Q41 5 50 5Q59 5 58 13Q58 18 56 21L55 24C60 27 66 23 72 26Q79 28 79 38L84 54Q86 59 83 65L80 68Q78 69 77 63L76 59L72 51L66 37Q64 48 61 53Q64 57 66 64Q68 72 65 88L64 94Q66 101 65 106L68 111Q68 113 61 113H57L55 107L54 94L52 85L50 71L48 85L46 94L45 107L43 113H37Q32 113 32 111L35 106Q34 101 36 94L35 88Q32 72 34 64Q36 57 39 53Q36 48 34 37L28 51L24 59L23 63Q22 69 20 68L17 65Q14 59 16 54L21 38Q21 28 28 26C34 23 40 27 45 24L44 21Z';

/** Scalable, original front and rear silhouettes for the catalog’s existing muscle groups. */
export const ExerciseGroupCover: React.FC<{ group: MuscleGroup; hasVideo?: boolean }> = ({ group, hasVideo }) => {
  const id = 'exercise-muscles-' + React.useId();
  const artwork = approvedArtwork[group];
  return (
    <div className="pf-group-cover" data-cover-state="icon" data-muscle-group={group}>
      {artwork ? <img src={artwork} alt="" className="pf-group-reference-art" loading="lazy" decoding="async" />
        : <svg viewBox="0 0 100 116" className="pf-group-art" aria-hidden="true" fill="none">
        <defs>
          <linearGradient id={id + '-body'} x2=".92" y2=".38">
            <stop stopColor="#212326" /><stop offset=".25" stopColor="#474948" />
            <stop offset=".55" stopColor="#343739" /><stop offset=".71" stopColor="#222427" />
            <stop offset="1" stopColor="#444548" />
          </linearGradient>
          <radialGradient id={id + '-target'} cx=".34" cy=".35" r=".75">
            <stop stopColor="#ffe17a" /><stop offset=".59" stopColor="#f8ba15" /><stop offset="1" stopColor="#c37e05" />
          </radialGradient>
          <clipPath id={id + '-clip'}><path d={coverBody} /></clipPath>
        </defs>
        <circle cx="50" cy="57" r="44" stroke="#e9bb493e" strokeWidth=".55"/>
        <circle cx="50" cy="57" r="48" stroke="#e9bb4917" strokeWidth=".55"/>
        <path d={coverBody} fill={`url(#${id}-body)`} stroke="#b3a488" strokeWidth=".75" />
        <g clipPath={`url(#${id}-clip)`}>
          <path d={rear.has(group)
            ? 'M50 24V59M31 30Q44 32 47 45M69 30Q56 32 53 45M34 65Q42 71 50 63Q58 71 66 65M41 69Q44 80 40 88M59 69Q56 80 60 88'
            : 'M50 27V59M30 33Q36 42 49 39M70 33Q64 42 51 39M40 43Q50 47 60 43M41 49Q50 53 59 49M40 58L50 65L60 58M37 69Q43 75 40 87M63 69Q57 75 60 87'}
            stroke="#92938a" strokeOpacity=".38" strokeWidth=".65" />
          <path d="M26 39Q27 46 21 56M74 39Q73 46 79 56M38 94Q40 99 37 108M62 94Q60 99 63 108" stroke="#b5ac99" strokeOpacity=".35" strokeWidth=".65" />
          {regions[group].map((d,i)=><path key={i} d={d} fill={`url(#${id}-target)`} stroke="#ffd065" strokeWidth=".45" strokeLinejoin="round"/>)}
        </g>
        {group==='Mobility & Breathing' && <path d="M29 46Q19 54 28 65M71 46Q81 54 72 65" stroke="#ffc809" strokeOpacity=".75" strokeWidth="1.15" strokeLinecap="round"/>}
      </svg>}
      <span className="pf-cover-indicator" title={hasVideo ? 'Video cover unavailable' : 'No video yet'}>{hasVideo ? <Play size={13}/> : <VideoOff size={14}/>}<span className="sr-only">{hasVideo ? 'Video cover unavailable' : 'No video yet'}</span></span>
    </div>
  );
};

const isDirect = (v?: ExerciseVideo) => v?.kind === 'url' || v?.kind === 'file' || v?.kind === 'storage';
function DirectCover({ video, onUnavailable }: { video: ExerciseVideo; onUnavailable: () => void }) {
  const [src,setSrc]=useState<string|null>(null);
  const [ready,setReady]=useState(false);
  const target=useRef(0);
  useEffect(()=>{
    let cancelled=false, objectUrl:string|undefined;
    const resolve=async()=>{
      try {
        let result:string|null=null;
        if(video.kind==='storage') result=await videoUrl(video.src,video.bucket??'exercise-videos');
        else if(video.kind==='file') {const blob=await loadVideoFile(video.src); if(blob && !cancelled) {objectUrl=URL.createObjectURL(blob);result=objectUrl;}}
        else if(video.kind==='url') result=video.src;
        if(!cancelled) {if(result) setSrc(result);else onUnavailable();}
      } catch {if(!cancelled) onUnavailable();}
    };
    void resolve();
    return()=>{cancelled=true;if(objectUrl) URL.revokeObjectURL(objectUrl);};
  },[video.kind,video.src,video.bucket,onUnavailable]);
  if(!src) return null;
  return <video src={src} muted playsInline preload="metadata" aria-hidden="true" tabIndex={-1}
    data-cover-state={ready?'frame':'loading'} data-cover-time={ready?target.current:undefined}
    className="pf-real-cover" style={{opacity:ready?1:0}}
    onError={onUnavailable}
    onLoadedMetadata={e=>{
      const el=e.currentTarget;
      const requested=typeof video.coverTimeSec==='number' && Number.isFinite(video.coverTimeSec) && video.coverTimeSec>=0 ? video.coverTimeSec : 0.5;
      target.current=Number.isFinite(el.duration) ? Math.max(0,Math.min(requested,el.duration-0.05)) : 0;
      try {el.currentTime=target.current;} catch {onUnavailable();}
    }}
    onLoadedData={e=>{if(!e.currentTarget.seeking && Math.abs(e.currentTarget.currentTime-target.current)<0.12) setReady(true);}}
    onSeeked={e=>{if(e.currentTarget.readyState>=2 && Math.abs(e.currentTarget.currentTime-target.current)<0.12) setReady(true);}}
  />;
}

function MediaCover({exercise}:{exercise:Exercise}) {
  const video=exercise.video;
  const root=useRef<HTMLDivElement>(null);
  const [visible,setVisible]=useState(false);
  const [failed,setFailed]=useState(false);
  const [imageReady,setImageReady]=useState(false);
  const onUnavailable=React.useCallback(()=>setFailed(true),[]);
  useEffect(()=>{
    if(!video || !root.current) return;
    if(typeof IntersectionObserver==='undefined'){setVisible(true);return;}
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){setVisible(true);observer.disconnect();}},{rootMargin:'120px'});
    observer.observe(root.current);return()=>observer.disconnect();
  },[video]);
  const still=thumbnailUrl(video);
  const show=visible && !failed && !!video;
  return <div className="pf-cover-frame" ref={root}>
    <ExerciseGroupCover group={muscleGroupOf(exercise)} hasVideo={!!video}/>
    {show && still && <img src={still} alt="" loading="lazy" className="pf-real-cover" data-cover-state={imageReady?'image':'loading'} style={{opacity:imageReady?1:0}} onLoad={()=>setImageReady(true)} onError={onUnavailable}/>}
    {show && video && isDirect(video) && <DirectCover video={video} onUnavailable={onUnavailable}/>}
    {show && (still || isDirect(video)) && <span className="pf-cover-play" aria-hidden="true"><Play size={18} fill="currentColor"/></span>}
  </div>;
}

/** Remount when source or chosen frame changes so stale/previous video art cannot leak. */
export const ExerciseCover: React.FC<{exercise:Exercise}> = ({exercise}) => <MediaCover key={JSON.stringify([exercise.id,exercise.video?.kind,exercise.video?.src,exercise.video?.bucket,exercise.video?.coverTimeSec])} exercise={exercise}/>;
