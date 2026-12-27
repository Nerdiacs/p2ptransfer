# P2PTransfer - all build and test tooling runs in Docker. Local Make + Docker are enough.
SHELL := /bin/sh

IMAGE ?= p2ptransfer:local
E2E_IMAGE ?= p2ptransfer-e2e:local
DEV_IMAGE ?= p2ptransfer-dev:local
VERSION := $(strip $(shell cat VERSION))
REVISION ?= $(shell git rev-parse HEAD 2>/dev/null || echo unknown)
DOCKER ?= docker
GO_TEST_IMAGE ?= golang:1.27.3-bookworm
NODE_TEST_IMAGE ?= node:26-bookworm-slim
JOBS ?= $(shell nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)
E2E_WORKERS ?= $(JOBS)
GO_TEST_PARALLEL := -p $(JOBS) -parallel $(JOBS)
GO_DOCKER := $(DOCKER) run --rm -v "$(CURDIR)":/src -w /src -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE)
MINIFY_DOCKER := $(DOCKER) run --rm -v "$(CURDIR)":/src -w /src/tools/minify -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE)
ICONS_DOCKER := $(DOCKER) run --rm -v "$(CURDIR)":/src -w /src/tools/icons -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE)
# Also used inline so parallel test goals do not wait on a prerequisite job.
DOCKER_CHECK = command -v $(DOCKER) >/dev/null 2>&1 || { echo "error: Docker is required for this target (found no '$(DOCKER)' on PATH)."; exit 1; }

DIST_DIR := dist
DEV_DIR := $(DIST_DIR)/dev
RELEASE_DIR := $(DIST_DIR)/release
DEV_WEB := $(DEV_DIR)/web
RELEASE_WEB := $(RELEASE_DIR)/web
DEV_BIN := $(DEV_DIR)/p2ptransfer
RELEASE_BIN := $(RELEASE_DIR)/p2ptransfer

FEATURE_DIRS := .github assets cmd/p2ptransfer docker internal/approute internal/config internal/signaling internal/stats internal/webapp internal/devserver \
	internal/protocoltest internal/stun web web/src/core web/src/protocol web/src/strip web/src/app web/src/i18n \
	web/src/bg web/src/net web/src/workers web/src/pwa web/src/preview web/src/staging web/tests web/static tools/minify tools/dev tools/icons tools/release e2e docs

.DEFAULT_GOAL := all
.PHONY: all help build release dev assets assets-dev assets-release icons run test test-all test-go test-go-devserver \
	test-node test-minify test-icons test-dev-tools test-release-tool e2e check check-docs clean check-docker

all: help build

help: ## Show this help and build the Docker image when invoked without a target
	@printf 'P2PTransfer - local commands (no Go, Node or browser needed on this machine)\n\n'
	@printf 'Usage: make [target]\n\n'
	@printf 'Targets:\n'
	@awk 'BEGIN { FS = ":.*## " } /^[a-zA-Z0-9_-]+:.*## / { printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf '\nRunning "make" with no target prints this help, then builds dist/release and $(IMAGE) with Docker.\n'

check-docker:
	@$(DOCKER_CHECK)

icons: check-docker ## Regenerate favicon, Apple and Android icons from assets/logo_fullsize.png
	$(ICONS_DOCKER) go run . -src ../../assets/logo_fullsize.png -out ../../web/static/pwa

assets-release: ## Build release web assets into dist/release/web
	@$(DOCKER_CHECK)
	$(MINIFY_DOCKER) go run . -web ../../web -mode release -out ../../$(RELEASE_WEB)

assets-dev: check-docker ## Build dev web assets into dist/dev/web
	$(MINIFY_DOCKER) go run . -web ../../web -mode dev -out ../../$(DEV_WEB)

assets: assets-release assets-dev ## Build release and dev web assets into dist/

release: check-docker assets-release ## Build release web assets and static binary into dist/release
	$(GO_DOCKER) go build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=$(VERSION) -buildid=" -o $(RELEASE_BIN) ./cmd/p2ptransfer

dev: check-docker assets-dev ## Build dev web assets and static binary into dist/dev
	$(GO_DOCKER) go build -trimpath -tags dev -o $(DEV_BIN) ./cmd/p2ptransfer

build: check-docker release ## Build dist/release and the minimal production Docker image (scratch, non-root)
	$(DOCKER) build -f docker/Dockerfile --build-arg VERSION=$(VERSION) --build-arg REVISION=$(REVISION) -t $(IMAGE) .

run: check-docker ## Run dev mode with automatic Go/website rebuilds on http://localhost:8080
	@mkdir -p "$(CURDIR)/$(DIST_DIR)"
	$(DOCKER) build -f docker/dev.Dockerfile -t $(DEV_IMAGE) .
	$(DOCKER) run --rm --init --read-only --cap-drop ALL --security-opt no-new-privileges \
		--user "$$(id -u):$$(id -g)" --tmpfs /tmp:rw,exec,nosuid,size=1g,mode=1777 \
		-v "$(CURDIR):/src:ro" -v "$(CURDIR)/$(DIST_DIR):/src/dist:rw" \
		-p 8080:8080 -e P2PTRANSFER_PUBLIC_ORIGINS=http://localhost:8080,http://127.0.0.1:8080 \
		$(DEV_IMAGE)

check-docs: ## Verify SECURITY.md and every feature folder's AGENTS.md exist and are non-empty
	@test -s SECURITY.md || { echo "missing SECURITY.md"; exit 1; }
	@for d in $(FEATURE_DIRS); do test -s "$$d/AGENTS.md" || { echo "missing $$d/AGENTS.md"; exit 1; }; done
	@echo "docs: SECURITY.md and $(words $(FEATURE_DIRS)) feature guides present"

test: check-docker check-docs ## Run Go, tool and Node unit tests in parallel inside Docker containers
	@$(MAKE) --no-print-directory --output-sync=target -j$(JOBS) test-all

test-all: test-go test-go-devserver test-minify test-icons test-dev-tools test-release-tool test-node

test-go: assets-release
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)":/src:ro -w /src -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) \
		go test -race $(GO_TEST_PARALLEL) ./...

test-go-devserver:
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)":/src:ro -w /src -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) \
		go test -race -tags dev $(GO_TEST_PARALLEL) ./internal/devserver

test-minify:
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)/tools/minify":/src:ro -w /src -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) \
		go test $(GO_TEST_PARALLEL) ./...

test-icons:
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)":/src:ro -w /src/tools/icons -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) \
		go test $(GO_TEST_PARALLEL) ./...

test-dev-tools:
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)/tools/dev":/src:ro -w /src -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) \
		go test -race $(GO_TEST_PARALLEL) ./...

test-release-tool:
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)/tools/release":/src:ro -w /src -e GOFLAGS=-mod=readonly $(GO_TEST_IMAGE) \
		go test -race $(GO_TEST_PARALLEL) ./...

test-node:
	@$(DOCKER_CHECK)
	$(DOCKER) run --rm -v "$(CURDIR)/web":/web:ro -w /web $(NODE_TEST_IMAGE) \
		node --test --test-concurrency=$(JOBS) tests/*.test.mjs

e2e: check-docker release ## Build and run browser end-to-end tests (Playwright image) in Docker
	$(DOCKER) build -f docker/e2e.Dockerfile -t $(E2E_IMAGE) .
	$(DOCKER) run --rm --init --ipc=host -e P2PTRANSFER_E2E_WORKERS=$(E2E_WORKERS) $(E2E_IMAGE)

check: test e2e ## Run documentation guard, unit tests and browser end-to-end tests

clean: ## Remove distribution artifacts and local test output
	rm -rf e2e/test-results e2e/playwright-report coverage.out $(DIST_DIR)
