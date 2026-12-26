package main

import "testing"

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
