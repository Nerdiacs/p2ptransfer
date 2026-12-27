package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeGitHub struct {
	mu            sync.Mutex
	releases      []release
	packages      []packageVersion
	tags          map[string]tagRef
	nextReleaseID int64
	deletedTags   []string
}

func newFakeGitHub(t *testing.T) (*fakeGitHub, *apiClient) {
	t.Helper()
	fake := &fakeGitHub{
		nextReleaseID: 100,
		tags:          make(map[string]tagRef),
	}
	server := httptest.NewServer(fake.handler(t))
	t.Cleanup(server.Close)
	client, err := newAPIClient(server.URL, "test-token", "example/repo")
	if err != nil {
		t.Fatal(err)
	}
	client.pollInterval = time.Millisecond
	client.pollAttempts = 1
	return fake, client
}

func (f *fakeGitHub) handler(t *testing.T) http.Handler {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer test-token" {
			http.Error(w, `{"message":"bad credentials"}`, http.StatusUnauthorized)
			return
		}
		path := r.URL.Path
		switch {
		case r.Method == http.MethodGet && path == "/repos/example/repo":
			writeJSON(w, http.StatusOK, map[string]any{
				"full_name": "example/repo",
				"html_url":  "https://github.com/example/repo",
				"owner":     map[string]any{"login": "example", "type": "User"},
			})
		case r.Method == http.MethodGet && path == "/repos/example/repo/releases":
			writeJSON(w, http.StatusOK, f.releases)
		case r.Method == http.MethodPost && path == "/repos/example/repo/releases/generate-notes":
			writeJSON(w, http.StatusOK, generatedNotes{Name: "P2PTransfer 1.0.0", Body: "## Changes\n\n- First release"})
		case r.Method == http.MethodPost && path == "/repos/example/repo/releases":
			var request struct {
				TagName         string `json:"tag_name"`
				TargetCommitish string `json:"target_commitish"`
				Name            string `json:"name"`
				Body            string `json:"body"`
				Draft           bool   `json:"draft"`
			}
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Errorf("decode create release: %v", err)
				http.Error(w, `{"message":"bad request"}`, http.StatusBadRequest)
				return
			}
			for _, existing := range f.releases {
				if existing.TagName == request.TagName {
					http.Error(w, `{"message":"already_exists"}`, http.StatusUnprocessableEntity)
					return
				}
			}
			f.nextReleaseID++
			item := release{
				ID: f.nextReleaseID, TagName: request.TagName, TargetCommitish: request.TargetCommitish,
				Name: request.Name, Body: request.Body, Draft: request.Draft,
			}
			f.releases = append(f.releases, item)
			writeJSON(w, http.StatusCreated, item)
		case strings.HasPrefix(path, "/repos/example/repo/releases/"):
			id, _ := strconv.ParseInt(strings.TrimPrefix(path, "/repos/example/repo/releases/"), 10, 64)
			index := -1
			for i := range f.releases {
				if f.releases[i].ID == id {
					index = i
					break
				}
			}
			if index < 0 {
				http.Error(w, `{"message":"Not Found"}`, http.StatusNotFound)
				return
			}
			switch r.Method {
			case http.MethodPatch:
				var fields map[string]any
				if err := json.NewDecoder(r.Body).Decode(&fields); err != nil {
					t.Errorf("decode patch: %v", err)
				}
				if value, ok := fields["body"].(string); ok {
					f.releases[index].Body = value
				}
				if value, ok := fields["name"].(string); ok {
					f.releases[index].Name = value
				}
				if value, ok := fields["draft"].(bool); ok {
					f.releases[index].Draft = value
				}
				writeJSON(w, http.StatusOK, f.releases[index])
			case http.MethodDelete:
				f.releases = append(f.releases[:index], f.releases[index+1:]...)
				w.WriteHeader(http.StatusNoContent)
			}
		case strings.HasPrefix(path, "/repos/example/repo/git/ref/tags/"):
			tag := strings.TrimPrefix(path, "/repos/example/repo/git/ref/tags/")
			ref, ok := f.tags[tag]
			if !ok {
				http.Error(w, `{"message":"Not Found"}`, http.StatusNotFound)
				return
			}
			writeJSON(w, http.StatusOK, ref)
		case strings.HasPrefix(path, "/repos/example/repo/git/refs/tags/"):
			tag := strings.TrimPrefix(path, "/repos/example/repo/git/refs/tags/")
			f.deletedTags = append(f.deletedTags, tag)
			delete(f.tags, tag)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && path == "/users/example/packages/container/repo/versions":
			writeJSON(w, http.StatusOK, f.packages)
		case r.Method == http.MethodDelete && strings.HasPrefix(path, "/users/example/packages/container/repo/versions/"):
			id, _ := strconv.ParseInt(strings.TrimPrefix(path, "/users/example/packages/container/repo/versions/"), 10, 64)
			for i := range f.packages {
				if f.packages[i].ID == id {
					f.packages = append(f.packages[:i], f.packages[i+1:]...)
					w.WriteHeader(http.StatusNoContent)
					return
				}
			}
			http.Error(w, `{"message":"Not Found"}`, http.StatusNotFound)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, path)
			http.Error(w, `{"message":"unexpected route"}`, http.StatusNotFound)
		}
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func TestDraftAndPublishAreIdempotent(t *testing.T) {
	fake, client := newFakeGitHub(t)
	version, _ := parseVersion("1.0.0")
	ctx := context.Background()

	if err := ensureDraft(ctx, client, version, testSHA); err != nil {
		t.Fatal(err)
	}
	if err := ensureDraft(ctx, client, version, testSHA); err != nil {
		t.Fatalf("second draft call: %v", err)
	}
	if len(fake.releases) != 1 || !fake.releases[0].Draft {
		t.Fatalf("releases = %+v", fake.releases)
	}
	if !strings.Contains(fake.releases[0].Body, releaseMarker) {
		t.Fatal("draft is missing the managed marker")
	}

	digest := "sha256:" + strings.Repeat("b", 64)
	image := imageFor("1.0.0", 5)
	image.Name = digest
	fake.packages = []packageVersion{image}
	if err := publishRelease(ctx, client, version, testSHA, digest); err != nil {
		t.Fatal(err)
	}
	if err := publishRelease(ctx, client, version, testSHA, digest); err != nil {
		t.Fatalf("second publish call: %v", err)
	}
	if len(fake.releases) != 1 || fake.releases[0].Draft {
		t.Fatalf("releases = %+v", fake.releases)
	}
	if !strings.Contains(fake.releases[0].Body, digest) || !strings.Contains(fake.releases[0].Body, releaseMarker) {
		t.Fatalf("published body = %q", fake.releases[0].Body)
	}
}

func TestPublishRejectsWrongDigest(t *testing.T) {
	fake, client := newFakeGitHub(t)
	version, _ := parseVersion("1.0.0")
	ctx := context.Background()
	if err := ensureDraft(ctx, client, version, testSHA); err != nil {
		t.Fatal(err)
	}
	digest := "sha256:" + strings.Repeat("b", 64)
	other := "sha256:" + strings.Repeat("c", 64)
	var item packageVersion
	item.ID = 5
	item.Name = digest
	item.Metadata.Container.Tags = []string{"1.0.0"}
	fake.packages = []packageVersion{item}
	if err := publishRelease(ctx, client, version, testSHA, other); err == nil {
		t.Fatal("mismatched digest must fail")
	}
	if len(fake.releases) != 1 || !fake.releases[0].Draft {
		t.Fatal("failed publish must leave the draft untouched")
	}
}

func TestPruneDeletesOnlyOldManagedArtifacts(t *testing.T) {
	fake, client := newFakeGitHub(t)
	for i := 1; i <= 5; i++ {
		version := fmt.Sprintf("1.%d.0", i)
		item := managedReleaseFor(version)
		item.ID = int64(i)
		fake.releases = append(fake.releases, item)
		image := imageFor(version, int64(i))
		if i == 5 {
			image.Metadata.Container.Tags = append(image.Metadata.Container.Tags, "latest")
		}
		fake.packages = append(fake.packages, image)
		ref := tagRef{Ref: "refs/tags/v" + version}
		ref.Object.SHA = testSHA
		ref.Object.Type = "commit"
		fake.tags["v"+version] = ref
	}
	manual := release{ID: 50, TagName: "v9.0.0", Body: "manual"}
	manualImage := imageFor("9.0.0", 50)
	fake.releases = append(fake.releases, manual)
	fake.packages = append(fake.packages, manualImage)

	if err := prune(context.Background(), client); err != nil {
		t.Fatal(err)
	}
	if len(fake.releases) != 5 {
		t.Fatalf("releases after prune = %+v", fake.releases)
	}
	if len(fake.packages) != 5 {
		t.Fatalf("packages after prune = %+v", fake.packages)
	}
	if len(fake.deletedTags) != 1 || fake.deletedTags[0] != "v1.1.0" {
		t.Fatalf("deleted tags = %v", fake.deletedTags)
	}
	foundManual := false
	for _, item := range fake.releases {
		if item.TagName == "v1.1.0" {
			t.Fatal("old managed release was not deleted")
		}
		if item.TagName == "v9.0.0" {
			foundManual = true
		}
	}
	if !foundManual {
		t.Fatal("manual release was deleted")
	}
}

func TestMissingTagDeletionIsIdempotent(t *testing.T) {
	t.Parallel()
	missing := &apiError{Status: http.StatusUnprocessableEntity, Message: "Reference does not exist"}
	if !isMissingReference(missing) {
		t.Fatal("missing tag response must be treated as already deleted")
	}
	protected := &apiError{Status: http.StatusUnprocessableEntity, Message: "Reference is protected"}
	if isMissingReference(protected) {
		t.Fatal("protected tag must remain an error")
	}
}

func TestListReleasesPaginates(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		page := r.URL.Query().Get("page")
		if r.URL.Path != "/repos/example/repo/releases" || r.URL.Query().Get("per_page") != "100" {
			t.Errorf("unexpected request %s", r.URL.String())
			http.NotFound(w, r)
			return
		}
		var items []release
		if page == "1" {
			for i := 0; i < 100; i++ {
				items = append(items, release{ID: int64(i + 1), TagName: fmt.Sprintf("draft-%d", i), Draft: true})
			}
		} else if page == "2" {
			items = append(items, release{ID: 101, TagName: "last", Draft: true})
		}
		writeJSON(w, http.StatusOK, items)
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL, "test-token", "example/repo")
	if err != nil {
		t.Fatal(err)
	}
	releases, err := client.listReleases(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(releases) != 101 || releases[100].TagName != "last" {
		t.Fatalf("got %d releases, last=%+v", len(releases), releases[len(releases)-1])
	}
}

func TestPruneRefusesStaleLatest(t *testing.T) {
	fake, client := newFakeGitHub(t)
	for i := 1; i <= 2; i++ {
		version := fmt.Sprintf("1.%d.0", i)
		item := managedReleaseFor(version)
		item.ID = int64(i)
		fake.releases = append(fake.releases, item)
		image := imageFor(version, int64(i))
		if i == 1 {
			image.Metadata.Container.Tags = append(image.Metadata.Container.Tags, "latest")
		}
		fake.packages = append(fake.packages, image)
	}
	if err := prune(context.Background(), client); err == nil {
		t.Fatal("stale latest must stop pruning")
	}
	if len(fake.releases) != 2 || len(fake.packages) != 2 {
		t.Fatal("prune must not delete anything when latest is stale")
	}
}
