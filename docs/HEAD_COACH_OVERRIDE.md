# Head coach override — 2027-01-01

Requested by the owner, Hamoon Hosseinpour. **Not deployed.** Three independent parts:

| Part | Change | How it goes live |
| --- | --- | --- |
| Invites | The head coach can send the app invite for any client in the organization. Client ownership is unchanged. | Deploy the `send-invite` Edge Function |
| Program editing | The head coach can edit any trainer's library program. The designer, number, validation and revision checks are unchanged. | Apply `supabase/proposals/head_coach_program_editing.sql` after a verified backup |
| Coach name on each day | The weekly calendar shows "Created by" and, when different, "Edited by". "My Programs" lists only your own programs. | Signed frontend release |

Other trainers gain nothing. The server decides who the head coach is from `org_members`; there is no browser switch.

Rollback: redeploy the previous `send-invite`; run `head_coach_program_editing_rollback.sql`, which keeps saved edits;
use the signed chain's frontend rollback.

Coach names containing digits, such as an email user name, are never shown. Set real names under Coaches > More actions > Edit name.

Inviting, archiving and removing coaches already exist under Coaches. A coach's clients must be transferred first.
