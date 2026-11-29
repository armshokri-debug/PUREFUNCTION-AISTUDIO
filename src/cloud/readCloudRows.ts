/** Load the complete RLS-scoped dataset before publishing it to the store.
 * Stable keyset pagination avoids PostgREST's default row cap and offset drift.
 * The initial exact count is a consistency check, not a snapshot guarantee.
 * Never return partial results after an error or an observed change in row count.
 */
export const CLOUD_PAGE_SIZE = 500;
type Page<T> = {data:T[]|null;error?:{message:string}|null;count?:number|null};
export async function readCloudRows<T extends {id:string}>(
  request:(after:string|null,size:number,count:boolean)=>PromiseLike<Page<T>>,
  cancelled:()=>boolean=()=>false
):Promise<T[]> {
  const rows:T[]=[];
  const seen=new Set<string>();
  let cursor:string|null=null;
  let expected:number|null=null;
  for (;;) {
    if(cancelled())throw Error('Load cancelled');
    const page=await request(cursor,CLOUD_PAGE_SIZE,expected===null);
    if(cancelled())throw Error('Load cancelled');
    if(page.error)throw Error(page.error.message);
    if(!Array.isArray(page.data))throw Error('Unable to verify complete records. Please reload.');
    if(expected===null){
      if(typeof page.count!=='number'||!Number.isSafeInteger(page.count)||page.count<0)throw Error('Unable to verify record count. Please reload.');
      expected=page.count;
    }
    if(page.data.length>CLOUD_PAGE_SIZE)throw Error('Unexpected page size. Please reload.');
    for(const row of page.data){
      if(typeof row.id!=='string'||!row.id||seen.has(row.id))throw Error('Records changed during loading. Please reload.');
      rows.push(row);seen.add(row.id);
    }
    if(rows.length>expected||(!page.data.length&&rows.length!==expected))throw Error('Records changed during loading. Please reload.');
    if(rows.length===expected)return rows;
    cursor=page.data.at(-1)!.id;
  }
}
