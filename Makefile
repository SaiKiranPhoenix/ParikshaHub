# Convenience wrapper around Docker Compose & local verification (REPO-13, INF-12, INF-18, OPS-09)
SHELL := /bin/sh

.PHONY: up up-obs down ps logs test scenarios loadtest scale-workers kill-restart verify-inf reset-demo dev-local

up:
	docker compose up --build -d

up-obs:
	docker compose --profile obs up --build -d

down:
	docker compose down

ps:
	docker compose ps

logs:
	docker compose logs -f --tail=100

test:
	docker compose run --rm tools test

scenarios:
	docker compose run --rm tools scenarios run all --seed 42 --scale small

loadtest:
	docker compose --profile loadtest run --rm loadtest

scale-workers:
	docker compose up -d --scale parikshahub-admitcard-svc=3 --scale parikshahub-scoring-svc=3 --scale parikshahub-query-svc=3

kill-restart:
	node tools/ops/compose-ops.mjs kill-restart parikshahub-scoring-svc

verify-inf:
	node tools/ops/compose-ops.mjs verify-isolation
	node tools/ops/compose-ops.mjs kill-restart parikshahub-scoring-svc
	node tools/ops/compose-ops.mjs random-order-boot

# Clean destructive reset of persistent local volumes (INF-18, OPS-09)
reset-demo:
	docker compose down -v --remove-orphans

# Zero-Docker local developer mode
dev-local:
	pnpm dev:local
