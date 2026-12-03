import {describe,it,expect,vi} from 'vitest';
import {readTenantMail} from '../../../supabase/functions/_shared/tenant-mail';
import {layout} from '../../../supabase/functions/_shared/email-core';
import {handleResetPassword} from '../../../supabase/functions/reset-password/handler';
const fixture={
  PF_DEPLOYMENT_MODE:'tenant', APP_URL:'https://app.alpha.example',
  PF_TENANT_BACKEND_URL:'https://api.alpha.example',SUPABASE_URL:'https://api.alpha.example',
  PF_TENANT_BRAND:'Alpha Gym',PF_TENANT_MAIL_DOMAIN:'mail.alpha.example',
  EMAIL_FROM:'hello@mail.alpha.example',TRANSACTIONAL_EMAIL_FROM:'accounts@mail.alpha.example'
};
const read=(env:Record<string,string|undefined>)=>readTenantMail(k=>env[k]);
describe('tenant mail isolation',()=>{
  it('retains existing mode only on known legacy projects or local tests',()=>{
    expect(read({})).toBeNull();
    expect(read({SUPABASE_URL:'https://rugwzvztweiffprkxfdc.supabase.co'})).toBeNull();
    expect(()=>read({SUPABASE_URL:'https://api.alpha.example'})).toThrow();
    expect(()=>read({...fixture,PF_DEPLOYMENT_MODE:undefined})).toThrow();
  });
  it('requires explicit mode, exact backend and dedicated sender and disables delivery by default',()=>{
    expect(read(fixture)).toEqual({brand:'Alpha Gym',appUrl:'https://app.alpha.example/',from:'Alpha Gym <hello@mail.alpha.example>',transactionalFrom:'Alpha Gym <accounts@mail.alpha.example>',enabled:false});
    for(const override of [
      {APP_URL:'https://armshokri-debug.github.io/'},{APP_URL:'http://app.alpha.example'},
      {APP_URL:'https://app.alpha.example/?reset=bad'},{SUPABASE_URL:'https://api.beta.example'},
      {PF_TENANT_BACKEND_URL:'https://rugwzvztweiffprkxfdc.supabase.co'},
      {EMAIL_FROM:'sender@mail.beta.example'},{TRANSACTIONAL_EMAIL_FROM:undefined},
      {PF_TENANT_BRAND:'Bad\nBrand'},{PF_TENANT_MAIL_DOMAIN:'gmail.com'},
      {PF_TENANT_MAIL_ENABLED:'yes'}
    ]) expect(()=>read({...fixture,...override})).toThrow();
    expect(read({...fixture,PF_TENANT_MAIL_ENABLED:'true'})?.enabled).toBe(true);
  });
  it('escapes the brand in a neutral template and sends reset links only to its own app',async()=>{
    expect(layout('Hello',['test'],undefined,'Alpha & Beta')).toContain('Alpha &amp; Beta');
    const config=read(fixture)!;
    const send=vi.fn(async(..._args:unknown[])=>({ok:true as const}));
    const res=await handleResetPassword(new Request('https://api.alpha.example/reset',{
      method:'POST',headers:{'Content-Type':'application/json',Origin:'https://armshokri-debug.github.io'},
      body:JSON.stringify({email:'member@example.invalid'})
    }),{appUrl:config.appUrl,brand:config.brand,generateRecoveryLink:async()=>({hashedToken:'synthetic'}),sendEmail:send});
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledOnce();
    const args=send.mock.calls[0] as unknown as string[];
    expect(args[1]).toContain('Alpha Gym');
    expect(args[2]).toContain('https://app.alpha.example/?reset=synthetic');
    expect(args[2]).not.toMatch(/Pure Function|github\.io/);
  });
});
