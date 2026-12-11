import { describe, expect, it, vi } from 'vitest';
import { mergeIndependentJson, saveWithIndependentRebase } from '../independentRebase';
const base = {id:'client-a',email:'synthetic@example.test',data:{name:'Synthetic',inBody:{weight:70,bmr:1000},history:[{id:'one',weight:70}],optional:'old'}};
const left = {...base,data:{...base.data,inBody:{...base.data.inBody,weight:72}}};
const right = {...base,data:{...base.data,inBody:{...base.data.inBody,bmr:1100}}};
const combined = {...base,data:{...base.data,inBody:{weight:72,bmr:1100}}};
describe('independent JSON conflict resolution', () => {
  it('merges independent nested profile fields and retains untouched history', () => {
    expect(mergeIndependentJson(base,left,right)).toEqual({ok:true,value:combined});
    expect(base.data.inBody.weight).toBe(70);
  });
  it('accepts equal intent without a duplicate change', () => {
    expect(mergeIndependentJson(base,left,left)).toEqual({ok:true,value:left});
  });
  it('rejects overlapping scalar, array, deletion versus edit and type changes', () => {
    expect(mergeIndependentJson(base,left,{...base,data:{...base.data,inBody:{...base.data.inBody,weight:75}}})).toEqual({ok:false});
    expect(mergeIndependentJson([1,2],[1,3],[4,2])).toEqual({ok:false});
    expect(mergeIndependentJson({field:{a:1,b:2}},{},{field:{a:2,b:2}})).toEqual({ok:false});
    expect(mergeIndependentJson({field:{a:1}},{field:null},{field:{a:2}})).toEqual({ok:false});
  });
  it('distinguishes deletion, null and missing and retains other edits', () => {
    expect(mergeIndependentJson({a:1,b:1},{b:1},{a:1,b:2})).toEqual({ok:true,value:{b:2}});
    expect(mergeIndependentJson({a:1},{},{a:null})).toEqual({ok:false});
  });
  it('merges JSON keys without prototype setters', () => {
    const result = mergeIndependentJson(JSON.parse('{"__proto__":{"a":1},"x":0}'),JSON.parse('{"__proto__":{"a":2},"x":0}'),JSON.parse('{"__proto__":{"a":1},"x":1}'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(Object.prototype.hasOwnProperty.call(result.value,'__proto__')).toBe(true);
    expect(({} as {a?:number}).a).toBeUndefined();
  });
});
describe('bounded compare and swap', () => {
  const transport = () => ({
    active: vi.fn(),
    read: vi.fn(async () => ({row:right,version:'v2'})),
    write: vi.fn<(row:typeof base,version:string)=>Promise<string|null>>().mockResolvedValueOnce(null).mockResolvedValueOnce('v3')
  });
  it('re-reads and performs exactly one CAS with merged data', async () => {
    const t=transport();
    expect(await saveWithIndependentRebase(base,left,'v1',t)).toEqual({row:combined,version:'v3'});
    expect(t.write.mock.calls).toEqual([[left,'v1'],[combined,'v2']]);
  });
  it('acknowledges an identical committed intent without another write', async () => {
    const t=transport();t.read.mockResolvedValueOnce({row:left,version:'v2'});
    expect(await saveWithIndependentRebase(base,left,'v1',t)).toEqual({row:left,version:'v2'});
    expect(t.write).toHaveBeenCalledTimes(1);
  });
  it('never retries overlapping edits or a second version conflict', async () => {
    const a=transport();a.read.mockResolvedValueOnce({row:{...left,data:{...left.data,inBody:{weight:99,bmr:1000}}},version:'v2'});
    await expect(saveWithIndependentRebase(base,left,'v1',a)).rejects.toMatchObject({code:'40001'});
    expect(a.write).toHaveBeenCalledTimes(1);
    const b=transport();b.write.mockReset().mockResolvedValue(null);
    await expect(saveWithIndependentRebase(base,left,'v1',b)).rejects.toMatchObject({code:'40001'});
    expect(b.write).toHaveBeenCalledTimes(2);
  });
  it('does not rebase permission or duplicate errors', async () => {
    for(const code of ['42501','23505','23503']) {
      const t=transport();t.write.mockReset().mockRejectedValue({code});
      await expect(saveWithIndependentRebase(base,left,'v1',t)).rejects.toMatchObject({code});
      expect(t.read).not.toHaveBeenCalled();
    }
  });
  it('does not retry after session change or same version', async () => {
    const t=transport();t.active.mockImplementationOnce(()=>{}).mockImplementationOnce(()=>{throw Error('session changed')});
    await expect(saveWithIndependentRebase(base,left,'v1',t)).rejects.toThrow('session changed');
    expect(t.read).not.toHaveBeenCalled();
    const s=transport();s.read.mockResolvedValueOnce({row:right,version:'v1'});
    await expect(saveWithIndependentRebase(base,left,'v1',s)).rejects.toMatchObject({code:'40001'});
    expect(s.write).toHaveBeenCalledTimes(1);
  });
  it('rejects disappeared or different records rather than recreating them', async () => {
    const t=transport();
    t.read.mockResolvedValueOnce({row:{...right,id:'other'},version:'v2'});
    await expect(saveWithIndependentRebase(base,left,'v1',t)).rejects.toMatchObject({code:'40001'});
    expect(t.write).toHaveBeenCalledTimes(1);
    const missing={...transport(),read:async()=>null};
    await expect(saveWithIndependentRebase(base,left,'v1',missing)).rejects.toMatchObject({code:'40001'});
    expect(missing.write).toHaveBeenCalledTimes(1);
  });
});
