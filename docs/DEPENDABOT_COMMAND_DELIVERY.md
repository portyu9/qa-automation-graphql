# Native Dependabot command delivery

The accepted core's refresh comments combine a bot command with audit metadata.
Java PR #127 demonstrated that this format could remain unacknowledged while a
literal-only command was immediately acknowledged and caused native regeneration.
This adapter separates actual delivery from existing exact-head owner intent.

Only a same-repository canonical signed bot head with stale-base-only provenance
and a configured native owner credential can qualify. Complete comment inventory,
unique exact-head native-owner intent, confirmed write-ahead receipt, immediate
PR recheck, standalone literal POST, exact readback and final receipt are required.
A uniquely witnessed lost response can be recovered; ambiguous POSTs are never
replayed. Main advancement cannot reset a source-head/command budget, and a
later rebase intent cannot regress an already authorized recreate phase.

Delivery runs before and after the unchanged core governor. The first call can
consume an intent left by a prior invocation even if the core's later independent
Docker fallback refuses; the second can immediately deliver a new intent. Core
failures are never masked. Existing fallback, cleanup, semantic/provenance rules,
scanner gates, approval and merge paths remain byte-identical. No new authority,
permission, credential or direct bot-ref mutation is introduced.

Comment PATCH is not compare-and-swap. An immediate read rejects observed owner
edits but cannot atomically exclude a later edit. Ambiguous reserved delivery is
reported as an operational error, not empty or successful evidence.

## Lineage and acceptance

Pre-branch receipt: issue #81. Accepted main
`6a9af57d0a6acaf63275c8481765f9801279d567`, tree
`51599077c37e33e13f8e11ca4148088f0b6aa7f8`. Direct open-PR inventory empty;
complete branch inventory main only. No competing or divergent live historical
branch remains. Core blob `580344bc6acabdf205b4fc0c06cecfd752d19fcd` is
unchanged. Workflow baseline `3414d67a4138bef4f5804abe3e51ad5c96b00641` gets
only explicit test/adapter integration; config baseline
`77cfc30f8390ee12147a5b431b77130ec514dbcb` adds two protected paths.

33 protocol tests pass locally on Node22. Require native exact-head lint,
framework CI, security, docs and governance, then resulting-main qualification.
Protocol fixtures alone are not evidence of a fresh live bot update.
