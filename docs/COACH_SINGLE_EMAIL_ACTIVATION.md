# Coach invitation: one email, one activation

- Head coach grants the invitation and sends one single-use Supabase OTP link via Resend. No generic signup URL or second verification email.
- New account: verify the email link, set a password once, enter the coach workspace. The database withholds the coach profile and allowlist until acceptance.
- Existing verified orphan account: open the link, view the fixed invited email, choose and confirm a password, then accept; preserve the original Auth ID and user data. Both new and existing coaches use the same password setup, with no skip option. Accounts linked to client data remain blocked.
- Grant expiration, cancellation, reissue without account recreation, wrong identity, missing password, replay, and permission checks verified in a rolled-back QA transaction.
- Browser regression scenarios use a mocked email/OTP service; real provider delivery and real-device acceptance still require an actual inbox test.
- Deploy order: reviewed SQL, frontend, invite-trainer Edge Function (or coordinate release to avoid old clients using new links). No client invitation changes intended.
