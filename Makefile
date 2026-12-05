# Convenience wrapper around Docker Compose & local verification (REPO-13, INF-12, OPS-09)
SHELL := /bin/sh

.PHONY: up down ps logs test scenarios scale-workers reset-demo dev-local

up:
	docker compose up --build -d

down:
	docker compose down

ps:
	docker compose ps

logs:
	docker compose logs -f --tail=100

test:
	docker compose run --rm tools test

scenarios:
	docker compose run --rm scenarios run all --seed 42 --scale small

scale-workers:
	docker compose up -d --scale parikshahub-admitcard-svc=3 --scale parikshahub-scoring-svc=3 --scale parikshahub-query-svc=3

# Clean destructive reset of persistent local volumes (OPS-09)
reset-demo:
	docker compose down -v --remove-orphans

# Zero-Docker local developer mode
dev-local:
	pnpm dev:local
