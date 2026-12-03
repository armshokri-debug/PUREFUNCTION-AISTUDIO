import {describe,it,expect} from 'vitest';
import {configureToml} from './local-stack-config.mjs';
const input='project_id = "pf-schema-local"\n[auth]\nenabled = true\n# signing_keys_path = "./default.json"\njwt_secret = "old"\n[auth.email]\nenable_signup = true\n';
const settings={jwt_secret:'random-only',signing_keys_path:'./signing_keys.json',publishable_key:'sb_publishable_synthetic',secret_key:'sb_secret_synthetic'};
describe('disposable local signing config',()=>{
 it('changes only the auth identity fields while preserving nested configuration',()=>{
  const text=configureToml(input,settings);
  for(const [k,v] of Object.entries(settings))expect(text).toContain(k+' = '+JSON.stringify(v));
  expect(text).not.toContain('jwt_secret = "old"');
  expect(text).toContain('[auth.email]\nenable_signup = true');
  expect(text).toContain('project_id = "pf-schema-local"');
 });
 it('fails closed on missing auth section or unsafe config values',()=>{
  expect(()=>configureToml('[api]\nport=54321',settings)).toThrow();
  expect(()=>configureToml(input,{...settings,jwt_secret:'bad"\n[api]'})).toThrow();
 });
});
