package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseVersion(t *testing.T) {
	t.Parallel()
	valid := []string{"0.0.0", "0.1.0", "1.2.3", "10.20.30"}
	for _, input := range valid {
		input := input
		t.Run(input, func(t *testing.T) {
			t.Parallel()
			version, err := parseVersion(input)
			if err != nil {
				t.Fatalf("parseVersion(%q): %v", input, err)
			}
			if version.String() != input {
				t.Fatalf("round trip = %q, want %q", version.String(), input)
			}
			if version.Tag() != "v"+input {
				t.Fatalf("tag = %q", version.Tag())
			}
		})
	}
	invalid := []string{
		"", "v1.2.3", "1.2", "1.2.3.4", "1.2.3-rc.1", "1.2.3+build", "01.2.3",
		"1.02.3", "1.2.03", " 1.2.3", "1.2.3 ", "1..3", "a.b.c",
		"18446744073709551616.0.0",
	}
	for _, input := range invalid {
		input := input
		t.Run("invalid_"+input, func(t *testing.T) {
			t.Parallel()
			if _, err := parseVersion(input); err == nil {
				t.Fatalf("parseVersion(%q) unexpectedly succeeded", input)
			}
		})
	}
}

func TestVersionCompare(t *testing.T) {
	t.Parallel()
	ordered := []string{"0.0.0", "0.0.1", "0.1.0", "1.0.0", "1.0.1", "1.1.0", "2.0.0"}
	for i := 0; i+1 < len(ordered); i++ {
		left, _ := parseVersion(ordered[i])
		right, _ := parseVersion(ordered[i+1])
		if left.Compare(right) >= 0 || right.Compare(left) <= 0 {
			t.Fatalf("expected %s < %s", left, right)
		}
	}
	a, _ := parseVersion("1.2.3")
	if a.Compare(a) != 0 {
		t.Fatal("equal versions must compare equal")
	}
}

func TestReadVersionFile(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	for name, content := range map[string]string{
		"newline":    "1.2.3\n",
		"no-newline": "1.2.3",
	} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		version, err := readVersionFile(path)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if version.String() != "1.2.3" {
			t.Fatalf("%s: got %s", name, version)
		}
	}
	for _, content := range []string{"1.2.3\n\n", "1.2.3\r\n", "\n1.2.3", "1.2.3\n4.5.6\n"} {
		path := filepath.Join(dir, "bad-"+strings.ReplaceAll(content, "\n", "_"))
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readVersionFile(path); err == nil {
			t.Fatalf("content %q unexpectedly accepted", content)
		}
	}
}
