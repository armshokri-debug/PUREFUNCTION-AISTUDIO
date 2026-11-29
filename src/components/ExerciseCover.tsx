import React, { useEffect, useRef, useState } from 'react';
import { Play, VideoOff } from 'lucide-react';
import type { Exercise, ExerciseVideo } from '../types';
import { muscleGroupOf, type MuscleGroup } from '../lib/exerciseSearch';
import { thumbnailUrl } from '../lib/media';
import { loadVideoFile } from '../lib/videoStore';
import { videoUrl } from '../cloud/videos';

const regions: Record<MuscleGroup, string[]> = {
  Chest: ['M37 28 Q46 25 49 31 L49 40 Q39 44 34 36Z','M63 28 Q54 25 51 31 L51 40 Q61 44 66 36Z'],
  Back: ['M35 29 Q50 20 65 29 L60 48 L50 53 L40 48Z'],
  Shoulders: ['M28 27 Q36 22 39 31 L32 40 L24 37Z','M72 27 Q64 22 61 31 L68 40 L76 37Z'],
  Biceps: ['M26 39 Q31 37 33 42 L29 54 L23 53Z','M74 39 Q69 37 67 42 L71 54 L77 53Z'],
  Triceps: ['M23 38 L29 41 L25 54 L19 52Z','M77 38 L71 41 L75 54 L81 52Z'],
  Quads: ['M39 65 L48 67 L47 85 L37 86Z','M61 65 L52 67 L53 85 L63 86Z'],
  Hamstrings: ['M38 66 Q44 64 48 69 L46 85 L37 85Z','M62 66 Q56 64 52 69 L54 85 L63 85Z'],
  Glutes: ['M36 56 Q43 53 49 59 L49 66 Q39 69 35 62Z','M64 56 Q57 53 51 59 L51 66 Q61 69 65 62Z'],
  Calves: ['M38 88 L46 88 L44 104 L36 105Z','M62 88 L54 88 L56 104 L64 105Z'],
  'Hips & Adductors': ['M36 50 L44 56 L40 67 L32 59Z','M64 50 L56 56 L60 67 L68 59Z','M47 68 L53 68 L54 80 L46 80Z'],
  Core: ['M42 39 L58 39 L59 54 L50 60 L41 54Z'],
  'Full Body': ['M35 27 Q50 21 65 27 L60 52 L65 63 L62 83 L57 103 L53 103 L50 69 L47 103 L43 103 L38 83 L35 63 L40 52Z','M27 31 L33 36 L24 60 L19 58Z','M73 31 L67 36 L76 60 L81 58Z'],
  'Mobility & Breathing': ['M40 31 Q33 40 39 48 L48 47 L48 31Z','M60 31 Q67 40 61 48 L52 47 L52 31Z']
};
const rear = new Set<MuscleGroup>(['Back','Triceps','Hamstrings','Glutes','Calves']);

/** Symbolic muscle-group artwork, not an exercise instruction or anatomical diagram. */
export const ExerciseGroupCover: React.FC<{ group: MuscleGroup; hasVideo?: boolean }> = ({ group, hasVideo }) => (
  <div className="pf-group-cover" data-cover-state="icon" data-muscle-group={group}>
    <svg viewBox="0 0 100 116" className="pf-group-art" aria-hidden="true" fill="none">
      <circle cx="50" cy="57" r="48" stroke="#e9bb4924" strokeWidth="0.8"/>
      <circle cx="50" cy="57" r="40" stroke="#e9bb4915" strokeWidth="0.8"/>
      <path d="M42 13 Q42 5 50 5 Q58 5 58 13 L57 20 L53 24 H47 L43 20Z" fill="#3b414b" stroke="#8b929f" strokeWidth="1.1"/>
      <path d="M46 24 L38 26 Q30 22 25 30 L20 42 L16 58 L19 64 L24 61 L31 44 L35 36 L39 48 L34 60 L36 70 L34 87 L34 108 L42 111 L46 106 L49 78 L50 71 L51 78 L54 106 L58 111 L66 108 L66 87 L64 70 L66 60 L61 48 L65 36 L69 44 L76 61 L81 64 L84 58 L80 42 L75 30 Q70 22 62 26 L54 24Z" fill="#343a44" stroke="#9198a2" strokeWidth="1.2" strokeLinejoin="round"/>
      {rear.has(group) ? <path d="M50 25 V59 M36 32 Q43 33 47 45 M64 32 Q57 33 53 45 M36 66 Q50 61 64 66" stroke="#6f7782" strokeWidth="1.1"/> : <path d="M50 26 V58 M34 37 Q42 42 49 39 M66 37 Q58 42 51 39 M41 45 H59 M42 50 H58 M40 60 L50 66 L60 60" stroke="#6f7782" strokeWidth="1.1"/>}
      <path d="M31 40 L24 56 M69 40 L76 56 M41 69 L40 84 M59 69 L60 84 M40 90 L40 104 M60 90 L60 104" stroke="#6f7782" strokeWidth="1.1"/>
      {regions[group].map((d,i)=><path key={i} d={d} fill="#ffc809" stroke="#ffe29a" strokeWidth="0.7" strokeLinejoin="round"/>)}
      {group==='Mobility & Breathing' && <path d="M25 46 Q12 57 24 69 M75 46 Q88 57 76 69" stroke="#ffc809" strokeWidth="2" strokeLinecap="round"/>}
    </svg>
    <span className="pf-cover-indicator" title={hasVideo ? 'Video cover unavailable' : 'No video yet'}>{hasVideo ? <Play size={13}/> : <VideoOff size={14}/>}<span className="sr-only">{hasVideo ? 'Video cover unavailable' : 'No video yet'}</span></span>
  </div>
);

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
