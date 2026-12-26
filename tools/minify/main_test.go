package main

import (
	"path/filepath"
	"testing"
)

func TestPathContains(t *testing.T) {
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

func TestMinifyHTML(t *testing.T) {
	in := "<!-- remove -->\n<p>keep  text</p>\n"
	if got := minifyHTML(in); got != "<p>keep text</p>" {
		t.Fatalf("minifyHTML() = %q", got)
	}
}
