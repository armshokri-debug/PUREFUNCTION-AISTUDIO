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
import chestArtwork from '../assets/anatomy/photo/library-chest.webp';
import backArtwork from '../assets/anatomy/photo/library-back.webp';
import bicepsArtwork from '../assets/anatomy/photo/library-biceps.webp';
import hamstringsArtwork from '../assets/anatomy/photo/library-hamstrings.webp';
import calvesArtwork from '../assets/anatomy/photo/library-calves.webp';
import full_bodyArtwork from '../assets/anatomy/photo/library-full-body.webp';
import mobilityArtwork from '../assets/anatomy/photo/library-mobility.webp';

const approvedArtwork: Record<MuscleGroup, string> = {
  'Hips & Adductors': hipsArtwork,
  'Core': coreArtwork,
  'Quads': quadsArtwork,
  'Glutes': glutesArtwork,
  'Shoulders': shouldersArtwork,
  'Triceps': tricepsArtwork,
  'Chest': chestArtwork,
  'Back': backArtwork,
  'Biceps': bicepsArtwork,
  'Hamstrings': hamstringsArtwork,
  'Calves': calvesArtwork,
  'Full Body': full_bodyArtwork,
  'Mobility & Breathing': mobilityArtwork,
};

export const ExerciseGroupCover: React.FC<{ group: MuscleGroup; hasVideo?: boolean }> = ({ group, hasVideo }) => (
  <div className="pf-group-cover" data-cover-state="icon" data-muscle-group={group}>
    <img src={approvedArtwork[group]} alt="" className="pf-group-reference-art" loading="lazy" decoding="async" />
    <span className="pf-cover-indicator" title={hasVideo ? 'Video cover unavailable' : 'No video yet'}>
      {hasVideo ? <Play size={13} /> : <VideoOff size={14} />}
      <span className="sr-only">{hasVideo ? 'Video cover unavailable' : 'No video yet'}</span>
    </span>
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
