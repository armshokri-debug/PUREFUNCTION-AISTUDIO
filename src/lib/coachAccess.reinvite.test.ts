import { describe, expect, it } from 'vitest';
import { blocksCoachInvite } from './coachAccess';
const row = { email: 'coach@example.invalid', coach_id: 'coach-id', display_name: 'Coach', verified: true };
describe('removed coach reinvitation', () => {
  it('permits a fresh invitation for a removed coach', () => expect(blocksCoachInvite({...row,team_role:'removed_coach'})).toBe(false));
  it('keeps archive as restore only', () => expect(blocksCoachInvite({...row,team_role:'archived_coach'})).toBe(true));
  it('blocks active and unverified coach accounts', () => { expect(blocksCoachInvite({...row,team_role:'coach'})).toBe(true); expect(blocksCoachInvite({...row,team_role:'coach',verified:false})).toBe(true); });
  it('allows an existing pending invitation to be resent', () => expect(blocksCoachInvite({...row,coach_id:null,team_role:'pending',existing_invitation:true})).toBe(false));
});
