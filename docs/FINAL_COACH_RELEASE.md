# Final coach release — review-only, production unchanged

The reported active Contabo predecessor is `af40e824b7fa10f24448ddecd54c493cb4b92bf9`, manifest
`abeab8d6a10829a1b1bce6e084bcd14fcd3f07f614820d448c64acb185c9cc2a`.
This is a historical owner receipt, not a fresh live observation.

The GitHub artifact is a checksummed source review package, not a signed
production executable. It contains no production key, data, signing key, or
server credential. It contains the exact tested source tree and separately
reviewable SQL, activation guard and rollback. The owner already has the
previous deployed `PF-Stabilize-af40e82-Rebuilt.command`; its exact checksum
and reconstructed predecessor manifest must match before building.
The local freezer runs two identical builds with Node 22.14.0 and the pinned
lockfile, taking only the public anon configuration from the verified prior
binary. npm may require registry access. It does not contact Contabo, sign,
upload, run SQL or activate. Existing output is never overwritten.

After all eight CI jobs pass and the candidate is approved, unzip the artifact
and run `bash PF-Final-Freeze.command` in its directory. The resulting
`~/Downloads/PF-Final-Coach.command` defaults to **offline verify only**.
An alternate prior command path and output path may be supplied as arguments.
Retain the printed SHA256.

Separate explicit owner approvals are required for every live step:
- `--prepare-only`: installed signed chain checks exact predecessor, owner
  key, fresh encrypted backup, isolated restore, health, and seal. No SQL or
  activation. Existing operator hashes must match; no operator installation.
- `--sql`: atomic installation of **only** the two optional workout identity
  read functions. Exact existing trainer membership and roster definitions,
  attribution trigger and grants are verified. Prior migrations are not
  replayed. The host checks the sealed backup and active predecessor.
- `--activate`: rechecks exact SQL, signed manifest, backup, health and seal;
  switches only through the existing supervised atomic release chain.
- `--rollback`: restore signed predecessor frontend, retain all database data.
  Only if separately approved, `--undo-sql` removes the two optional functions
  after rollback and exact-definition verification. No historical restore over
  newer data. Stop on HOLD; do not retry ambiguous SQL or activation blindly.

No remote telemetry DNS/config change, SMTP change, production backup or
release is performed by CI. Existing health monitoring is preserved. Fresh
backup, restore, live catalog and coach/athlete user acceptance are live
gates, not pre-claimed successes. Historical data without valid attribution
continues without an invented label. Never use the synthetic self-test output
as a production artifact.
