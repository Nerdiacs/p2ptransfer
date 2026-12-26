# P2PTransfer - all build and test tooling runs in Docker. Local Make + Docker are enough.
SHELL := /bin/sh

IMAGE ?= p2pft:local
E2E_IMAGE ?= p2pft-e2e:local
VERSION ?= dev
DOCKER ?= docker
GO_TEST_IMAGE ?= golang:1.27.3-bookworm
NODE_TEST_IMAGE ?= node:26-bookworm-slim

FEATURE_DIRS := cmd/p2pft internal/config internal/signaling internal/webapp internal/protocoltest \
	web web/src/core web/src/protocol web/src/strip web/src/app web/src/i18n web/src/bg web/src/net \
	web/src/workers web/tests tools/minify e2e docs

.DEFAULT_GOAL := all
.PHONY: all help build run assets test e2e check check-docs clean check-docker

all: help build

help: ## Show this help and build the Docker image when invoked without a target
	@printf 'P2PTransfer - local commands (no Go, Node or browser needed on this machine)\n\n'
	@printf 'Usage: make [target]\n\n'
	@printf 'Targets:\n'
	@awk 'BEGIN { FS = ":.*## " } /^[a-zA-Z0-9_-]+:.*## / { printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf '\nRunning "make" with no target prints this help, then builds $(IMAGE) with Docker.\n'

check-docker:
	@command -v $(DOCKER) >/dev/null 2>&1 || { echo "error: Docker is required for this target (found no '$(DOCKER)' on PATH)."; exit 1; }

build: check-docker ## Build the production Docker image (multi-stage, distroless, non-root)
	$(DOCKER) build --target runtime --build-arg VERSION=$(VERSION) -t $(IMAGE) .

run: build ## Build and run locally on http://localhost:8080 (read-only, no capabilities)
	$(DOCKER) run --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
		-p 8080:8080 -e P2PFT_PUBLIC_ORIGINS=http://localhost:8080,http://127.0.0.1:8080 $(IMAGE)

check-docs: ## Verify SECURITY.md and every feature folder's AGENTS.md exist and are non-empty
	@test -s SECURITY.md || { echo "missing SECURITY.md"; exit 1; }
	@for d in $(FEATURE_DIRS); do test -s "$$d/AGENTS.md" || { echo "missing $$d/AGENTS.md"; exit 1; }; done
	@echo "docs: SECURITY.md and $(words $(FEATURE_DIRS)) feature guides present"

assets: ## Build the generated web assets into the git-ignored web/dist
	$(DOCKER) run --rm -v "$(CURDIR)":/src -w /src/tools/minify $(GO_TEST_IMAGE) go run . -web ../../web -out ../../web/dist

test: check-docker check-docs assets ## Run Go tests (race) and Node unit tests inside Docker containers
	$(DOCKER) run --rm -v "$(CURDIR)":/src:ro -w /src -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) go test -race ./...
	$(DOCKER) run --rm -v "$(CURDIR)/web":/web:ro -w /web $(NODE_TEST_IMAGE) node --test tests/*.test.mjs

e2e: check-docker ## Build and run browser end-to-end tests (Playwright image) in Docker
	$(DOCKER) build -f e2e/Dockerfile -t $(E2E_IMAGE) .
	$(DOCKER) run --rm --init --ipc=host $(E2E_IMAGE)

check: test e2e ## Run documentation guard, unit tests and browser end-to-end tests

clean: ## Remove local test artifacts and generated web assets
	rm -rf e2e/test-results e2e/playwright-report bin coverage.out web/dist
