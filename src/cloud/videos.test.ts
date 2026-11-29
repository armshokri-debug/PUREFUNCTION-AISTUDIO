import { beforeEach, describe, expect, it, vi } from 'vitest';

const { remove,upload,createSignedUrl,getSession,getUser,onAuthStateChange,auth } = vi.hoisted(() => ({
  remove:vi.fn(),upload:vi.fn(),createSignedUrl:vi.fn(),getSession:vi.fn(),getUser:vi.fn(),
  onAuthStateChange:vi.fn(),
  auth:{callback:null as null|((event:string,session:{user:{id:string}}|null)=>void)}
}));

vi.mock('./supabase', () => ({
  supabase: { auth: {getSession,getUser,onAuthStateChange:(callback:NonNullable<typeof auth.callback>)=>{auth.callback=callback;return onAuthStateChange(callback);} }, storage: { from: () => ({ remove,upload,createSignedUrl }) } }
}));

import { deleteExerciseVideo, videoUrl, uploadClientVideo, CLOUD_VIDEO_MAX_BYTES } from './videos';

describe('deleteExerciseVideo', () => {
  const path = 'coach-id/exercise-id/video.mp4';

  beforeEach(() => remove.mockReset());

  it('succeeds only when the requested object is returned as removed', async () => {
    remove.mockResolvedValue({ data: [{ name: path }], error: null });
    await expect(deleteExerciseVideo(path)).resolves.toBeUndefined();
    expect(remove).toHaveBeenCalledWith([path]);
  });

  it('propagates Storage permission errors', async () => {
    remove.mockResolvedValue({ data: null, error: new Error('Not authorized') });
    await expect(deleteExerciseVideo(path)).rejects.toThrow('Not authorized');
  });

  it('does not report success when Storage removed nothing', async () => {
    remove.mockResolvedValue({ data: [], error: null });
    await expect(deleteExerciseVideo(path)).rejects.toThrow('Video was not removed');
  });
});

describe('private video URLs and upload boundary',()=>{
 const path='coach-id/exercise-id/video.mp4';
 const user=(id:string)=>({user:{id}});
 const setUser=(id:string|null)=>{getSession.mockResolvedValue({data:{session:id?user(id):null},error:null});auth.callback?.(id?'SIGNED_IN':'SIGNED_OUT',id?user(id):null);};
 beforeEach(()=>{createSignedUrl.mockReset();upload.mockReset();setUser(null);setUser('coach-a');});
 it('coalesces concurrent requests and reuses the scoped cache',async()=>{
   createSignedUrl.mockResolvedValue({data:{signedUrl:'https://test.invalid/a'},error:null});
   expect(await Promise.all([videoUrl(path),videoUrl(path),videoUrl(path)])).toEqual(Array(3).fill('https://test.invalid/a'));
   expect(createSignedUrl).toHaveBeenCalledTimes(1);
   expect(await videoUrl(path)).toBe('https://test.invalid/a');
 });
 it('never returns a previous user URL after sign-out or account switch',async()=>{
   createSignedUrl.mockResolvedValueOnce({data:{signedUrl:'https://test.invalid/a'},error:null});
   await videoUrl(path,'client-videos');
   setUser(null);
   expect(await videoUrl(path,'client-videos')).toBeNull();
   setUser('coach-b');
   createSignedUrl.mockResolvedValueOnce({data:null,error:new Error('denied')});
   expect(await videoUrl(path,'client-videos')).toBeNull();
   expect(createSignedUrl).toHaveBeenCalledTimes(2);
 });
 it('discards an in-flight signature across an auth change',async()=>{
   let resolve!: (v:unknown)=>void;
   createSignedUrl.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));
   const request=videoUrl(path);
   await vi.waitFor(()=>expect(createSignedUrl).toHaveBeenCalledTimes(1));
   setUser('coach-b');resolve({data:{signedUrl:'https://test.invalid/a'},error:null});
   expect(await request).toBeNull();
 });
 it('rejects invalid, oversized and empty uploads before storage access',async()=>{
   const big={name:'x.mp4',type:'video/mp4',size:CLOUD_VIDEO_MAX_BYTES+1} as File;
   await expect(uploadClientVideo('client',big)).rejects.toThrow('50 MB');
   await expect(uploadClientVideo('client',new File([],'x.mp4',{type:'video/mp4'}))).rejects.toThrow();
   await expect(uploadClientVideo('client',new File(['x'],'x.mp4',{type:'image/png'}))).rejects.toThrow('match');
   expect(upload).not.toHaveBeenCalled();
 });
 it('uses distinct keys for concurrent valid uploads',async()=>{
   upload.mockResolvedValue({error:null});
   const file=new File(['video'],'x.mp4',{type:'video/mp4'});
   const result=await Promise.all([uploadClientVideo('client',file),uploadClientVideo('client',file)]);
   expect(result[0]).not.toBe(result[1]);
   expect(upload.mock.calls.every(c=>c[2].upsert===false)).toBe(true);
 });
});
