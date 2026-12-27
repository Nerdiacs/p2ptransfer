package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestClassify(t *testing.T) {
	t.Parallel()
	tests := []struct {
		path string
		want changeKind
	}{
		{"web/src/app.js", kindWeb},
		{"web/src/app.css", kindWeb},
		{"web/index.html", kindWeb},
		{"web/app.html", kindWeb},
		{"web/site.webmanifest", kindWeb},
		{"web/static/pwa/icon-192.png", kindWeb},
		{"web/tests/ui.test.mjs", kindNone},
		{"tools/minify/main.go", kindWeb},
		{"tools/minify/main_test.go", kindNone},
		{"tools/minify/go.mod", kindWeb},
		{"cmd/p2ptransfer/main.go", kindGo},
		{"internal/webapp/server.go", kindGo},
		{"assets_dev.go", kindGo},
		{"assets_dev_test.go", kindNone},
		{"go.mod", kindGo},
		{"go.sum", kindGo},
		{"docs/protocol.md", kindNone},
		{"e2e/send.spec.js", kindNone},
		{"dist/dev/web/app.html", kindNone},
	}
	for _, tt := range tests {
		if got := classify(tt.path); got != tt.want {
			t.Errorf("classify(%q) = %v, want %v", tt.path, got, tt.want)
		}
	}
}

func TestScanAndChanged(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("web/src/app.js", "one")
	write("cmd/p2ptransfer/main.go", "one")
	write("web/tests/ui.test.mjs", "ignored")
	write("docs/protocol.md", "ignored")
	write("dist/dev/web/app.html", "generated")

	first, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, ignored := range []string{"web/tests/ui.test.mjs", "docs/protocol.md", "dist/dev/web/app.html"} {
		if _, ok := first[ignored]; ok {
			t.Fatalf("scan included ignored file %s", ignored)
		}
	}
	if len(first) != 2 {
		t.Fatalf("scan found %d files, want 2: %v", len(first), first)
	}

	changedNow, web := changed(first, first)
	if changedNow || web {
		t.Fatal("identical snapshots reported a change")
	}

	write("web/tests/ui.test.mjs", "changed test")
	second, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	changedNow, web = changed(first, second)
	if changedNow || web {
		t.Fatal("test-only change triggered a rebuild")
	}

	write("web/src/app.js", "two")
	third, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	changedNow, web = changed(second, third)
	if !changedNow || !web {
		t.Fatalf("web change = %v, called web = %v; want true, true", changedNow, web)
	}

	write("cmd/p2ptransfer/main.go", "two")
	fourth, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	changedNow, web = changed(third, fourth)
	if !changedNow || web {
		t.Fatalf("Go change = %v, called web = %v; want true, false", changedNow, web)
	}

	if err := os.Remove(filepath.Join(root, "cmd", "p2ptransfer", "main.go")); err != nil {
		t.Fatal(err)
	}
	fifth, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	changedNow, web = changed(fourth, fifth)
	if !changedNow || web {
		t.Fatalf("deletion change = %v, called web = %v; want true, false", changedNow, web)
	}
}

func TestServerEnvReplacesBuildID(t *testing.T) {
	t.Setenv("P2PTRANSFER_DEV_BUILD", "stale")
	t.Setenv("UNRELATED", "kept")
	env := serverEnv("fresh")
	builds := 0
	unrelated := false
	for _, item := range env {
		if item == "P2PTRANSFER_DEV_BUILD=fresh" {
			builds++
		}
		if item == "P2PTRANSFER_DEV_BUILD=stale" {
			t.Fatal("stale build id retained")
		}
		if item == "UNRELATED=kept" {
			unrelated = true
		}
	}
	if builds != 1 || !unrelated {
		t.Fatalf("server env invalid: %v", env)
	}
}
