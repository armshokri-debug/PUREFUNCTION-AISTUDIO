/** Load the complete RLS-scoped dataset before publishing it to the store.
 * Stable keyset pagination avoids PostgREST's default row cap and offset drift.
 *
 * A row count is an instant, not a lock. One load spans several requests, so a
 * concurrent INSERT or DELETE from another coach is ordinary traffic rather than
 * a corrupt dataset — but the previous version treated the first page's exact
 * count as a target and aborted the whole load the moment the set no longer
 * matched it. That turned a colleague adding a client into "Data needs a fresh
 * load" for a coach who had done nothing wrong.
 *
 * The scan now ends when it has collected the expected target or when the server
 * returns an empty page (which also honours a server row cap below
 * CLOUD_PAGE_SIZE, because collected rows — not the page length — are compared
 * with the target). It then re-reads one row to obtain the set's *current* total
 * and compares:
 *  - equal     -> proved complete at the end of the scan; return it;
 *  - different -> the set changed while it was being read. A row inserted behind
 *                 the cursor is invisible to keyset pagination, so the whole scan
 *                 is repeated from the start;
 *  - still different after CLOUD_MAX_LOADS -> fail closed, exactly as before.
 *
 * A malformed page, an oversized page, a duplicate id or a missing count is a
 * transport or server fault rather than a race: those still fail immediately and
 * are never retried. Partial results are never returned, and a load that cannot
 * be proven complete still surfaces the existing reload screen rather than a
 * silently incomplete roster.
 *
 * Cost: one extra single-row request per load compared with the previous
 * version. That is the price of proving completeness against the set as it is
 * now instead of as it was on the first page.
 */
export const CLOUD_PAGE_SIZE = 500;

/** Bounded full scans before a set that keeps changing is treated as unstable. */
export const CLOUD_MAX_LOADS = 3;

type Page<T> = {data:T[]|null;error?:{message:string}|null;count?:number|null};

const CHANGED = 'Records changed during loading. Please reload.';
const BAD_PAGE = 'Unable to verify complete records. Please reload.';
const BAD_COUNT = 'Unable to verify record count. Please reload.';

function exactCount(page:Page<unknown>):number {
  const {count} = page;
  if(typeof count!=='number'||!Number.isSafeInteger(count)||count<0)throw Error(BAD_COUNT);
  return count;
}

export async function readCloudRows<T extends {id:string}>(
  request:(after:string|null,size:number,count:boolean)=>PromiseLike<Page<T>>,
  cancelled:()=>boolean=()=>false
):Promise<T[]> {
  for(let pass=0;pass<CLOUD_MAX_LOADS;pass++){
    const rows=await scanOnce(request,cancelled);
    if(rows)return rows;
  }
  throw Error(CHANGED);
}

/**
 * One full keyset scan plus a completeness check. Returns null when another
 * writer changed the set during the scan, so the caller repeats it.
 */
async function scanOnce<T extends {id:string}>(
  request:(after:string|null,size:number,count:boolean)=>PromiseLike<Page<T>>,
  cancelled:()=>boolean
):Promise<T[]|null>{
  const rows:T[]=[];
  const seen=new Set<string>();
  let cursor:string|null=null;
  let expected:number|null=null;
  for(;;){
    if(cancelled())throw Error('Load cancelled');
    const page=await request(cursor,CLOUD_PAGE_SIZE,expected===null);
    if(cancelled())throw Error('Load cancelled');
    if(page.error)throw Error(page.error.message);
    if(!Array.isArray(page.data))throw Error(BAD_PAGE);
    if(expected===null)expected=exactCount(page);
    if(page.data.length>CLOUD_PAGE_SIZE)throw Error('Unexpected page size. Please reload.');
    for(const row of page.data){
      if(typeof row.id!=='string'||!row.id||seen.has(row.id))throw Error(CHANGED);
      rows.push(row);seen.add(row.id);
    }
    if(page.data.length)cursor=page.data[page.data.length-1].id;
    if(rows.length>expected)throw Error(CHANGED);
    if(rows.length===expected)break;
    // An empty page before the target means rows vanished: the set shrank while
    // it was being read. Re-scan rather than publish a partial roster.
    if(page.data.length===0)return null;
  }
  // Prove completeness against the set as it is now, not as it was on page one.
  if(cancelled())throw Error('Load cancelled');
  const fresh=await request(null,1,true);
  if(cancelled())throw Error('Load cancelled');
  if(fresh.error)throw Error(fresh.error.message);
  if(!Array.isArray(fresh.data))throw Error(BAD_PAGE);
  return exactCount(fresh)===rows.length?rows:null;
}
