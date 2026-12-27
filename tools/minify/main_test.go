package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPathContains(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	web := filepath.Join(base, "web")
	for _, tc := range []struct {
		parent string
		child  string
		want   bool
	}{
		{web, web, true},
		{web, filepath.Join(web, "src"), true},
		{base, web, true},
		{web, filepath.Join(base, "web-other"), false},
		{web, base, false},
	} {
		if got := pathContains(tc.parent, tc.child); got != tc.want {
			t.Errorf("pathContains(%q, %q) = %v, want %v", tc.parent, tc.child, got, tc.want)
		}
	}
}

func TestModeMinifies(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		mode   string
		minify bool
		ok     bool
	}{
		{"release", true, true},
		{"dev", false, true},
		{"other", false, false},
	} {
		minify, err := modeMinifies(tc.mode)
		if minify != tc.minify || (err == nil) != tc.ok {
			t.Errorf("modeMinifies(%q) = %v, %v", tc.mode, minify, err)
		}
	}
}

func TestRenderHTMLResolvesLogo(t *testing.T) {
	t.Parallel()
	got := renderHTML(
		`<link href="{{CSS}}"><script src="{{JS}}"></script><img src="{{LOGO}}" alt=""><link rel="manifest" href="{{MANIFEST}}">`,
		"/assets/app.css", "/assets/app.js", "/assets/site.webmanifest",
		"/assets/favicon.ico", "/assets/apple.png", "/assets/icon-192.abcdef123456.png",
	)
	for _, token := range []string{"{{", "}}"} {
		if strings.Contains(got, token) {
			t.Fatalf("placeholder left in %q", got)
		}
	}
	if !strings.Contains(got, `src="/assets/icon-192.abcdef123456.png"`) {
		t.Fatalf("logo URL not injected: %q", got)
	}
}

func TestMinifyHTML(t *testing.T) {
	t.Parallel()
	in := "<!-- remove -->\n<p>keep  text</p>\n"
	if got := minifyHTML(in); got != "<p>keep text</p>" {
		t.Fatalf("minifyHTML() = %q", got)
	}
}

func TestHashedAssetUsesContentHash(t *testing.T) {
	t.Parallel()
	first := hashedAsset("icon-192", ".png", []byte("one"))
	second := hashedAsset("icon-192", ".png", []byte("two"))
	if first.name == second.name || first.name != "icon-192."+first.hash+".png" {
		t.Fatalf("unexpected asset names: %q, %q", first.name, second.name)
	}
	if len(first.hash) != 12 || strings.ToLower(first.hash) != first.hash {
		t.Fatalf("unexpected hash %q", first.hash)
	}
	if !validStaticBase("icon-maskable-192") || validStaticBase("Icon") || validStaticBase("../x") {
		t.Fatal("static asset base validation is incorrect")
	}
}

func TestReplaceAssetRefsReportsMissing(t *testing.T) {
	t.Parallel()
	got, missing := replaceAssetRefs(
		`{"ok":"{{ASSET:icon-192.png}}","bad":"{{ASSET:nope.png}}"}`,
		map[string]string{"icon-192.png": "/assets/icon-192.abcdef123456.png"},
	)
	if !strings.Contains(got, "/assets/icon-192.abcdef123456.png") {
		t.Fatalf("reference not replaced: %s", got)
	}
	if len(missing) != 1 || missing[0] != "nope.png" {
		t.Fatalf("missing = %v, want [nope.png]", missing)
	}
}

func TestBuildWebmanifestValidatesReplacedJSON(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "site.webmanifest"),
		[]byte(`{"icons":[{"src":"{{ASSET:icon-192.png}}"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := buildWebmanifest(dir, true, map[string]string{"icon-192.png": "/assets/icon-192.abcdef123456.png"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), "\n") || !json.Valid(out) {
		t.Fatalf("manifest is not compact JSON: %q", out)
	}
	if _, err := buildWebmanifest(dir, true, map[string]string{}); err == nil {
		t.Fatal("missing asset reference should fail")
	}
}
