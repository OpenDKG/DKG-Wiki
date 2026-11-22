# Changelog

All notable changes are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow SemVer.

## [Unreleased]

### Added

- Section 33 planning baseline: research, architecture, protocols, test plan,
  bounty alignment, and ADRs 0001–0010.
- TypeScript/pnpm scaffold: Zod config loading, Pino logger, MUTF-8 Markdown
  chunker with round-trip tests, in-memory SQLite and N3 smoke coverage.
- CI: typecheck, tests, build, plus guards for licence, Node engine, and the
  absence of install lifecycle scripts.

### Verified

- Wiki.js `3.5.0` (`860f83ac861fc14db3778e404dd6eafefeb4c502`).
- DKG `v10.0.27` (`c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6`), floor `>=10.0.23`.
- DKG safe RDF literal ceiling: 60,000 Java MUTF-8 bytes.

[Unreleased]: https://github.com/OpenDKG/wikijs-dkg/commits/main
