# FORGE — Coding Task Factory

This is the expanded local implementation of the imported FORGE blueprint. It contains a five-task mixed-difficulty catalog, persistent factory runs, staged orchestration events, deterministic validation evidence, Harbor-shaped manifests, artifact records and a four-view console.

## Run locally

```sh
cd ~/Downloads/Innodata/Code-Task-Factory
cp .env.example .env
docker compose up -d postgres
DATABASE_URL=postgres://forge:forge_local_only@localhost:5432/forge_factory npm run db:migrate
npm test
npm start
```

Open http://localhost:4173 and select **Start factory run**.

## Track 1 mode

To run against the competition contract, include `"track":"track1"` in the factory-run request. Track 1 accepts only `pallets/click`, `colinhacks/zod`, or `open-source-parsers/jsoncpp` from GitHub, records the full checked-out commit, requires at least five substantively distinct candidates and five selected tasks, and keeps the existing staged agent pipeline for specification, coding, testing, validation, and packaging. The default local mode remains available for fixture and custom-repository development.

To enable real agent calls, set `GEMINI_LLM_KEY` in `.env`. The run records `gemini-generate-content` and the selected model. Without it, the run records `local-contract` mode explicitly.

## Implemented surfaces

- `src/factory.js`: task catalog, repository profile, run persistence, staged execution, validation evidence and Harbor manifests.
- `server.js`: `/api/v1` factory, repository, task, event and export APIs.
- `data/runs.json`: durable local run records.
- `public/`: Factory Overview, Pipeline Monitor, Task Explorer and Validation Laboratory.
- `test/`: catalog, validation, manifest and baseline tests.
- `db/`: PostgreSQL schema and seed data for states, transitions, policies, agents, prompts and validation profiles.
- `docker-compose.yml`: reproducible local PostgreSQL service.

## Deliberate scope

This is a runnable local execution plane. It does not claim production-grade container isolation, external LLM calls, PostgreSQL, Redis or a remote Harbor service yet. Those are the next integration seams; the local contracts and evidence model are in place for them.
